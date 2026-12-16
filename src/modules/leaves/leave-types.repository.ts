import { createRequest, sql, type Queryable } from '../../db/pool';

export interface LeaveTypeRow {
  LeaveTypeId: number;
  Name: string;
  Code: string;
  /** Days per calendar year; null means no limit. */
  AnnualDays: number | null;
  IsPaid: boolean;
  IsActive: boolean;
  SortOrder: number;
}

const SELECT = `SELECT LeaveTypeId, Name, Code, CAST(AnnualDays AS FLOAT) AS AnnualDays, IsPaid, IsActive, SortOrder
                  FROM dbo.LeaveTypes`;

export async function listLeaveTypes(includeInactive = false): Promise<LeaveTypeRow[]> {
  const request = await createRequest();
  const result = await request.query<LeaveTypeRow>(
    `${SELECT} ${includeInactive ? '' : 'WHERE IsActive = 1'} ORDER BY SortOrder, Name`,
  );
  return result.recordset;
}

export async function findLeaveType(id: number, db?: Queryable): Promise<LeaveTypeRow | null> {
  const request = await createRequest(db);
  const result = await request
    .input('id', sql.Int, id)
    .query<LeaveTypeRow>(`${SELECT} WHERE LeaveTypeId = @id`);
  return result.recordset[0] ?? null;
}

/** The first active type: what leave gets when no type is chosen (older apps). */
export async function defaultLeaveType(db?: Queryable): Promise<LeaveTypeRow | null> {
  const request = await createRequest(db);
  const result = await request.query<LeaveTypeRow>(
    `SELECT TOP (1) * FROM (${SELECT} WHERE IsActive = 1) t ORDER BY t.SortOrder, t.Name`,
  );
  return result.recordset[0] ?? null;
}

export interface LeaveTypeFields {
  name: string;
  code: string;
  annualDays: number | null;
  isPaid: boolean;
  isActive: boolean;
  sortOrder: number;
}

function bind(request: sql.Request, t: LeaveTypeFields) {
  return request
    .input('name', sql.NVarChar(60), t.name)
    .input('code', sql.NVarChar(10), t.code)
    .input('annualDays', sql.Decimal(5, 1), t.annualDays)
    .input('isPaid', sql.Bit, t.isPaid)
    .input('isActive', sql.Bit, t.isActive)
    .input('sortOrder', sql.Int, t.sortOrder);
}

export async function insertLeaveType(t: LeaveTypeFields): Promise<number> {
  const request = bind(await createRequest(), t);
  const result = await request.query<{ LeaveTypeId: number }>(
    `INSERT INTO dbo.LeaveTypes (Name, Code, AnnualDays, IsPaid, IsActive, SortOrder) OUTPUT INSERTED.LeaveTypeId
     VALUES (@name, @code, @annualDays, @isPaid, @isActive, @sortOrder)`,
  );
  return result.recordset[0]!.LeaveTypeId;
}

export async function updateLeaveType(id: number, t: LeaveTypeFields): Promise<void> {
  const request = bind(await createRequest(), t).input('id', sql.Int, id);
  await request.query(
    `UPDATE dbo.LeaveTypes
        SET Name = @name, Code = @code, AnnualDays = @annualDays, IsPaid = @isPaid, IsActive = @isActive,
            SortOrder = @sortOrder, UpdatedUtc = SYSUTCDATETIME()
      WHERE LeaveTypeId = @id`,
  );
}

/** The next sort position, after every existing type. */
export async function nextSortOrder(): Promise<number> {
  const request = await createRequest();
  const result = await request.query<{ n: number }>(
    'SELECT ISNULL(MAX(SortOrder), 0) + 1 AS n FROM dbo.LeaveTypes',
  );
  return result.recordset[0]!.n;
}
