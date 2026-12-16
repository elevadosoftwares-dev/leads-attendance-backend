import { createRequest, fromTimeColumn, sql, type Queryable } from '../../db/pool';
import { isoUtc } from '../../utils/time';
import { officeClause } from './office-scope';

export interface OfficeRow {
  OfficeId: number;
  Name: string;
  Address: string;
  Latitude: number;
  Longitude: number;
  RadiusMeters: number;
  /** Worst GPS accuracy (metres) accepted for a clock-in here. */
  MaxAccuracyMeters: number;
  DefaultShiftStart: Date;
  DefaultShiftEnd: Date;
  LateGraceMinutes: number;
  IsActive: boolean;
  UpdatedUtc: Date;
}

export interface OfficeListRow extends OfficeRow {
  EmployeeCount: number;
}

const OFFICE_COLUMNS =
  'o.OfficeId, o.Name, o.Address, o.Latitude, o.Longitude, o.RadiusMeters, o.MaxAccuracyMeters, o.DefaultShiftStart, o.DefaultShiftEnd, o.LateGraceMinutes, o.IsActive, o.UpdatedUtc';

/** The office as employees see it (geofence only). */
export interface OfficeDto {
  id: number;
  name: string;
  address: string;
  latitude: number;
  longitude: number;
  radiusMeters: number;
  /** Worst GPS accuracy (metres) accepted for a clock-in at this office. */
  maxAccuracyMeters: number;
}

/** Everything the super admin controls for one office: location, geofence and working time. */
export interface OfficeSettingsDto extends OfficeDto {
  defaultShiftStart: string;
  defaultShiftEnd: string;
  lateGraceMinutes: number;
  isActive: boolean;
  /** The company timezone (company-wide since several offices exist; kept here for older apps). */
  timezone: string;
  updatedUtc: string;
}

export interface OfficeListItemDto extends OfficeSettingsDto {
  /** Active employees whose home office this is. */
  employeeCount: number;
}

export function toOfficeDto(row: OfficeRow): OfficeDto {
  return {
    id: row.OfficeId,
    name: row.Name,
    address: row.Address,
    latitude: Number(row.Latitude),
    longitude: Number(row.Longitude),
    radiusMeters: row.RadiusMeters,
    maxAccuracyMeters: row.MaxAccuracyMeters,
  };
}

export function toOfficeSettingsDto(row: OfficeRow, timezone: string): OfficeSettingsDto {
  return {
    ...toOfficeDto(row),
    defaultShiftStart: fromTimeColumn(row.DefaultShiftStart),
    defaultShiftEnd: fromTimeColumn(row.DefaultShiftEnd),
    lateGraceMinutes: row.LateGraceMinutes,
    isActive: row.IsActive,
    timezone,
    updatedUtc: isoUtc(row.UpdatedUtc),
  };
}

export async function findOffice(officeId: number, db?: Queryable): Promise<OfficeRow | null> {
  const request = await createRequest(db);
  const result = await request
    .input('officeId', sql.Int, officeId)
    .query<OfficeRow>(`SELECT ${OFFICE_COLUMNS} FROM dbo.Offices o WHERE o.OfficeId = @officeId`);
  return result.recordset[0] ?? null;
}

/** The user's home office. */
export async function findOfficeForUser(userId: number, db?: Queryable): Promise<OfficeRow | null> {
  const request = await createRequest(db);
  const result = await request.input('userId', sql.Int, userId).query<OfficeRow>(
    `SELECT ${OFFICE_COLUMNS}
       FROM dbo.Users u JOIN dbo.Offices o ON o.OfficeId = u.OfficeId
      WHERE u.UserId = @userId`,
  );
  return result.recordset[0] ?? null;
}

/** Active offices the user may clock in at: the home office first, then linked offices by name. */
export async function listClockInOffices(userId: number, db?: Queryable): Promise<OfficeRow[]> {
  const request = await createRequest(db);
  const result = await request.input('userId', sql.Int, userId).query<OfficeRow & { IsHome: number }>(
    `SELECT ${OFFICE_COLUMNS}, CASE WHEN o.OfficeId = u.OfficeId THEN 1 ELSE 0 END AS IsHome
       FROM dbo.Users u
       JOIN dbo.Offices o
         ON o.OfficeId = u.OfficeId
         OR o.OfficeId IN (SELECT uo.OfficeId FROM dbo.UserOffices uo WHERE uo.UserId = u.UserId)
      WHERE u.UserId = @userId AND o.IsActive = 1
      ORDER BY IsHome DESC, o.Name, o.OfficeId`,
  );
  return result.recordset;
}

/** The office new users join when none is chosen: the first active one. */
export async function findDefaultOffice(db?: Queryable): Promise<OfficeRow | null> {
  const request = await createRequest(db);
  const result = await request.query<OfficeRow>(
    `SELECT TOP (1) ${OFFICE_COLUMNS} FROM dbo.Offices o WHERE o.IsActive = 1 ORDER BY o.OfficeId`,
  );
  return result.recordset[0] ?? null;
}

export async function listOffices(
  officeIds: number[] | null,
  opts: { includeInactive?: boolean } = {},
): Promise<OfficeListRow[]> {
  const request = await createRequest();
  const scope = officeClause(request, 'o.OfficeId', officeIds);
  request.input('includeInactive', sql.Bit, opts.includeInactive ?? false);
  const result = await request.query<OfficeListRow>(
    `SELECT ${OFFICE_COLUMNS},
            (SELECT COUNT(*) FROM dbo.Users u
              WHERE u.OfficeId = o.OfficeId AND u.IsActive = 1 AND u.Role = N'EMPLOYEE') AS EmployeeCount
       FROM dbo.Offices o
      WHERE ${scope} AND (@includeInactive = 1 OR o.IsActive = 1)
      ORDER BY o.IsActive DESC, o.Name, o.OfficeId`,
  );
  return result.recordset;
}

/** Id and name of every active office, for the sign-up form. */
export async function listActiveOfficeNames(): Promise<{ OfficeId: number; Name: string }[]> {
  const request = await createRequest();
  const result = await request.query<{ OfficeId: number; Name: string }>(
    'SELECT OfficeId, Name FROM dbo.Offices WHERE IsActive = 1 ORDER BY Name, OfficeId',
  );
  return result.recordset;
}

/** Which of the given office ids exist and are active. */
export async function findActiveOfficeIds(officeIds: number[], db?: Queryable): Promise<number[]> {
  if (officeIds.length === 0) return [];
  const request = await createRequest(db);
  const clause = officeClause(request, 'OfficeId', officeIds);
  const result = await request.query<{ OfficeId: number }>(
    `SELECT OfficeId FROM dbo.Offices WHERE IsActive = 1 AND ${clause}`,
  );
  return result.recordset.map((r) => r.OfficeId);
}

export interface NewOffice {
  name: string;
  address: string;
  latitude: number;
  longitude: number;
  radiusMeters: number;
  maxAccuracyMeters: number;
  defaultShiftStart: string;
  defaultShiftEnd: string;
  lateGraceMinutes: number;
}

export async function insertOffice(office: NewOffice, db?: Queryable): Promise<number> {
  const request = await createRequest(db);
  const result = await request
    .input('name', sql.NVarChar(150), office.name)
    .input('address', sql.NVarChar(300), office.address)
    .input('lat', sql.Decimal(9, 6), office.latitude)
    .input('lng', sql.Decimal(9, 6), office.longitude)
    .input('radius', sql.Int, office.radiusMeters)
    .input('accuracy', sql.Int, office.maxAccuracyMeters)
    .input('shiftStart', sql.VarChar(5), office.defaultShiftStart)
    .input('shiftEnd', sql.VarChar(5), office.defaultShiftEnd)
    .input('grace', sql.Int, office.lateGraceMinutes)
    .query<{ id: number }>(
      `INSERT INTO dbo.Offices (Name, Address, Latitude, Longitude, RadiusMeters, MaxAccuracyMeters, DefaultShiftStart,
                                DefaultShiftEnd, LateGraceMinutes)
       OUTPUT INSERTED.OfficeId AS id
       VALUES (@name, @address, @lat, @lng, @radius, @accuracy, CAST(@shiftStart AS TIME(0)), CAST(@shiftEnd AS TIME(0)), @grace)`,
    );
  return result.recordset[0]!.id;
}

export type OfficeChanges = Partial<NewOffice>;

export async function updateOffice(officeId: number, changes: OfficeChanges, db?: Queryable): Promise<void> {
  const request = await createRequest(db);
  await request
    .input('officeId', sql.Int, officeId)
    .input('name', sql.NVarChar(150), changes.name ?? null)
    .input('address', sql.NVarChar(300), changes.address ?? null)
    .input('lat', sql.Decimal(9, 6), changes.latitude ?? null)
    .input('lng', sql.Decimal(9, 6), changes.longitude ?? null)
    .input('radius', sql.Int, changes.radiusMeters ?? null)
    .input('accuracy', sql.Int, changes.maxAccuracyMeters ?? null)
    .input('shiftStart', sql.VarChar(5), changes.defaultShiftStart ?? null)
    .input('shiftEnd', sql.VarChar(5), changes.defaultShiftEnd ?? null)
    .input('grace', sql.Int, changes.lateGraceMinutes ?? null)
    .query(
      `UPDATE dbo.Offices
       SET Name = COALESCE(@name, Name),
           Address = COALESCE(@address, Address),
           Latitude = COALESCE(@lat, Latitude),
           Longitude = COALESCE(@lng, Longitude),
           RadiusMeters = COALESCE(@radius, RadiusMeters),
           MaxAccuracyMeters = COALESCE(@accuracy, MaxAccuracyMeters),
           DefaultShiftStart = COALESCE(CAST(@shiftStart AS TIME(0)), DefaultShiftStart),
           DefaultShiftEnd = COALESCE(CAST(@shiftEnd AS TIME(0)), DefaultShiftEnd),
           LateGraceMinutes = COALESCE(@grace, LateGraceMinutes),
           UpdatedUtc = SYSUTCDATETIME()
       WHERE OfficeId = @officeId`,
    );
}

export async function setOfficeActive(officeId: number, isActive: boolean, db?: Queryable): Promise<void> {
  const request = await createRequest(db);
  await request
    .input('officeId', sql.Int, officeId)
    .input('isActive', sql.Bit, isActive)
    .query(
      'UPDATE dbo.Offices SET IsActive = @isActive, UpdatedUtc = SYSUTCDATETIME() WHERE OfficeId = @officeId',
    );
}

/** Active users whose home office this is (an office cannot be retired while it has any). */
export async function countActiveHomeUsers(officeId: number, db?: Queryable): Promise<number> {
  const request = await createRequest(db);
  const result = await request
    .input('officeId', sql.Int, officeId)
    .query<{ n: number }>(
      `SELECT COUNT(*) AS n FROM dbo.Users WHERE OfficeId = @officeId AND Status IN (N'ACTIVE', N'PENDING')`,
    );
  return result.recordset[0]!.n;
}

/** Gives every user of the office the same shift (used when the office hours change). */
export async function setShiftForOffice(
  officeId: number,
  shift: { shiftStart: string; shiftEnd: string },
  db?: Queryable,
): Promise<void> {
  const request = await createRequest(db);
  await request
    .input('officeId', sql.Int, officeId)
    .input('shiftStart', sql.VarChar(5), shift.shiftStart)
    .input('shiftEnd', sql.VarChar(5), shift.shiftEnd)
    .query(
      `UPDATE dbo.Users
       SET ShiftStart = CAST(@shiftStart AS TIME(0)), ShiftEnd = CAST(@shiftEnd AS TIME(0)),
           UpdatedUtc = SYSUTCDATETIME()
       WHERE OfficeId = @officeId`,
    );
}

// ---------- Linked offices (UserOffices) ----------

/** Extra (non-home) offices per user, for the given users. */
export async function listLinkedOffices(
  userIds: number[],
  db?: Queryable,
): Promise<Map<number, { id: number; name: string }[]>> {
  const map = new Map<number, { id: number; name: string }[]>();
  if (userIds.length === 0) return map;
  const request = await createRequest(db);
  const clause = officeClause(request, 'uo.UserId', userIds);
  const result = await request.query<{ UserId: number; OfficeId: number; Name: string }>(
    `SELECT uo.UserId, o.OfficeId, o.Name
       FROM dbo.UserOffices uo JOIN dbo.Offices o ON o.OfficeId = uo.OfficeId
      WHERE ${clause}
      ORDER BY o.Name, o.OfficeId`,
  );
  for (const r of result.recordset) {
    const list = map.get(r.UserId) ?? [];
    list.push({ id: r.OfficeId, name: r.Name });
    map.set(r.UserId, list);
  }
  return map;
}

/** Replaces a user's linked offices (the home office is never stored here). */
export async function setLinkedOffices(userId: number, officeIds: number[], db: Queryable): Promise<void> {
  const request = await createRequest(db);
  await request.input('userId', sql.Int, userId).query('DELETE FROM dbo.UserOffices WHERE UserId = @userId');
  for (const officeId of officeIds) {
    const insert = await createRequest(db);
    await insert
      .input('userId', sql.Int, userId)
      .input('officeId', sql.Int, officeId)
      .query(
        `INSERT INTO dbo.UserOffices (UserId, OfficeId)
         SELECT @userId, @officeId WHERE NOT EXISTS (
           SELECT 1 FROM dbo.Users WHERE UserId = @userId AND OfficeId = @officeId)`,
      );
  }
}
