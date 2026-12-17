import { createRequest, dateParam, sql, type Queryable } from '../../db/pool';

/** A phone as stored: the hash of its device id, and what the app called it. */
export interface StoredDevice {
  hash: string;
  name: string | null;
  platform: string | null;
}

/** Active users other than `exceptUserId` whose registered phone is `hash`. */
export async function findDeviceOwners(
  hash: string,
  exceptUserId: number,
  db?: Queryable,
): Promise<{ UserId: number; Name: string }[]> {
  const request = await createRequest(db);
  const result = await request
    .input('hash', sql.Char(64), hash)
    .input('userId', sql.Int, exceptUserId)
    .query<{ UserId: number; Name: string }>(
      `SELECT UserId, Name FROM dbo.Users
        WHERE DeviceHash = @hash AND UserId <> @userId AND IsActive = 1
        ORDER BY Name`,
    );
  return result.recordset;
}

/** Makes `device` the user's registered phone. */
export async function registerDevice(userId: number, device: StoredDevice, db?: Queryable): Promise<void> {
  const request = await createRequest(db);
  await request
    .input('userId', sql.Int, userId)
    .input('hash', sql.Char(64), device.hash)
    .input('name', sql.NVarChar(100), device.name)
    .input('platform', sql.NVarChar(10), device.platform)
    .query(
      `UPDATE dbo.Users
          SET DeviceHash = @hash, DeviceName = @name, DevicePlatform = @platform,
              DeviceRegisteredUtc = SYSUTCDATETIME(), UpdatedUtc = SYSUTCDATETIME()
        WHERE UserId = @userId`,
    );
}

/** Forgets the user's registered phone: the next phone they clock in from becomes the registered one. */
export async function clearDevice(userId: number, db?: Queryable): Promise<void> {
  const request = await createRequest(db);
  await request.input('userId', sql.Int, userId).query(
    `UPDATE dbo.Users
          SET DeviceHash = NULL, DeviceName = NULL, DevicePlatform = NULL, DeviceRegisteredUtc = NULL,
              UpdatedUtc = SYSUTCDATETIME()
        WHERE UserId = @userId`,
  );
}

/** People other than `exceptUserId` who clocked in or out on this phone on `workDate`. */
export async function otherUsersOnDevice(
  hash: string,
  workDate: string,
  exceptUserId: number,
  db?: Queryable,
): Promise<{ UserId: number; Name: string }[]> {
  const request = await createRequest(db);
  const result = await request
    .input('hash', sql.Char(64), hash)
    .input('workDate', sql.Date, dateParam(workDate))
    .input('userId', sql.Int, exceptUserId)
    .query<{ UserId: number; Name: string }>(
      `SELECT DISTINCT u.UserId, u.Name
         FROM dbo.Attendance a JOIN dbo.Users u ON u.UserId = a.UserId
        WHERE a.WorkDate = @workDate AND a.UserId <> @userId
          AND (a.InDeviceHash = @hash OR a.OutDeviceHash = @hash)
        ORDER BY u.Name`,
    );
  return result.recordset;
}

/** One flagged record of the suspicious clock-ins report, once per other person who shared the phone that day. */
export interface SuspiciousRow {
  AttendanceId: number;
  UserId: number;
  Name: string;
  OfficeId: number;
  OfficeName: string;
  WorkDate: Date;
  ClockInUtc: Date;
  ClockOutUtc: Date | null;
  Timezone: string | null;
  InDeviceName: string | null;
  InDevicePlatform: string | null;
  InDeviceCheck: string | null;
  OutDeviceName: string | null;
  OutDevicePlatform: string | null;
  OutOtherDevice: boolean;
  RegisteredDeviceName: string | null;
  RegisteredDevicePlatform: string | null;
  /** For OTHER_USER: who the phone is registered to now (null if that registration was since reset). */
  DeviceOwnerName: string | null;
  SharedUserId: number | null;
  SharedUserName: string | null;
}

/**
 * Employees' attendance in [from, to] (by home office in `officesSql`) with any device warning: a clock-in on
 * another phone than the registered one, on someone else's phone or with no device info; a clock-out on another
 * phone than the clock-in; or a phone someone else clocked in or out on the same day.
 */
export async function listSuspicious(
  request: sql.Request,
  from: string,
  to: string,
  officesSql: string,
): Promise<SuspiciousRow[]> {
  const result = await request
    .input('from', sql.Date, dateParam(from))
    .input('to', sql.Date, dateParam(to))
    .query<SuspiciousRow>(
      `SELECT a.AttendanceId, a.UserId, u.Name, u.OfficeId, ho.Name AS OfficeName, a.WorkDate, a.ClockInUtc,
              a.ClockOutUtc, a.Timezone, a.InDeviceName, a.InDevicePlatform, a.InDeviceCheck,
              a.OutDeviceName, a.OutDevicePlatform,
              CAST(CASE WHEN a.OutDeviceHash IS NOT NULL AND a.InDeviceHash IS NOT NULL
                         AND a.OutDeviceHash <> a.InDeviceHash THEN 1 ELSE 0 END AS BIT) AS OutOtherDevice,
              u.DeviceName AS RegisteredDeviceName, u.DevicePlatform AS RegisteredDevicePlatform,
              owner.Name AS DeviceOwnerName,
              su.UserId AS SharedUserId, su.Name AS SharedUserName
         FROM dbo.Attendance a
         JOIN dbo.Users u ON u.UserId = a.UserId
         JOIN dbo.Offices ho ON ho.OfficeId = u.OfficeId
         OUTER APPLY (SELECT TOP 1 w.Name FROM dbo.Users w
                       WHERE a.InDeviceCheck = N'OTHER_USER' AND w.DeviceHash = a.InDeviceHash
                         AND w.UserId <> a.UserId AND w.IsActive = 1
                       ORDER BY w.Name) owner
         LEFT JOIN (SELECT DISTINCT o.WorkDate, o.UserId, o.InDeviceHash, o.OutDeviceHash
                      FROM dbo.Attendance o
                     WHERE o.WorkDate BETWEEN @from AND @to
                       AND (o.InDeviceHash IS NOT NULL OR o.OutDeviceHash IS NOT NULL)) o
           ON o.WorkDate = a.WorkDate AND o.UserId <> a.UserId
          AND (o.InDeviceHash IN (a.InDeviceHash, a.OutDeviceHash)
               OR o.OutDeviceHash IN (a.InDeviceHash, a.OutDeviceHash))
         LEFT JOIN dbo.Users su ON su.UserId = o.UserId
        WHERE a.WorkDate BETWEEN @from AND @to AND u.Role = N'EMPLOYEE' AND ${officesSql}
          AND (a.InDeviceCheck IN (N'MISMATCH', N'OTHER_USER', N'MISSING')
               OR o.UserId IS NOT NULL
               OR (a.OutDeviceHash IS NOT NULL AND a.InDeviceHash IS NOT NULL AND a.OutDeviceHash <> a.InDeviceHash))
        ORDER BY a.WorkDate DESC, u.Name, a.AttendanceId, su.Name`,
    );
  return result.recordset;
}
