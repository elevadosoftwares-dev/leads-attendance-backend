import { createRequest, dateParam, sql } from '../../db/pool';

export interface HolidayRow {
  HolidayId: number;
  HolidayDate: Date;
  Name: string;
  /** Null: every office. */
  OfficeId: number | null;
  OfficeName: string | null;
}

const SELECT = `
  SELECT h.HolidayId, h.HolidayDate, h.Name, h.OfficeId, o.Name AS OfficeName
    FROM dbo.Holidays h LEFT JOIN dbo.Offices o ON o.OfficeId = h.OfficeId`;

/**
 * Holidays in [from, to]. `officeIds` null lists every holiday; otherwise the company-wide ones and those of the
 * given offices.
 */
export async function listHolidays(
  from: string,
  to: string,
  officeIds: number[] | null = null,
): Promise<HolidayRow[]> {
  const request = await createRequest();
  request.input('from', sql.Date, dateParam(from)).input('to', sql.Date, dateParam(to));
  let officeSql = '1 = 1';
  if (officeIds !== null) {
    const names = officeIds.map((id, i) => {
      request.input(`office${i}`, sql.Int, id);
      return `@office${i}`;
    });
    officeSql =
      names.length === 0
        ? 'h.OfficeId IS NULL'
        : `(h.OfficeId IS NULL OR h.OfficeId IN (${names.join(', ')}))`;
  }
  const result = await request.query<HolidayRow>(
    `${SELECT} WHERE h.HolidayDate BETWEEN @from AND @to AND ${officeSql} ORDER BY h.HolidayDate, h.OfficeId`,
  );
  return result.recordset;
}

export async function findHoliday(id: number): Promise<HolidayRow | null> {
  const request = await createRequest();
  const result = await request
    .input('id', sql.Int, id)
    .query<HolidayRow>(`${SELECT} WHERE h.HolidayId = @id`);
  return result.recordset[0] ?? null;
}

export async function insertHoliday(h: {
  date: string;
  name: string;
  officeId: number | null;
  createdBy: number;
}): Promise<number> {
  const request = await createRequest();
  const result = await request
    .input('date', sql.Date, dateParam(h.date))
    .input('name', sql.NVarChar(100), h.name)
    .input('officeId', sql.Int, h.officeId)
    .input('createdBy', sql.Int, h.createdBy)
    .query<{ HolidayId: number }>(
      `INSERT INTO dbo.Holidays (HolidayDate, Name, OfficeId, CreatedBy) OUTPUT INSERTED.HolidayId
       VALUES (@date, @name, @officeId, @createdBy)`,
    );
  return result.recordset[0]!.HolidayId;
}

export async function updateHoliday(id: number, change: { date: string; name: string }): Promise<void> {
  const request = await createRequest();
  await request
    .input('id', sql.Int, id)
    .input('date', sql.Date, dateParam(change.date))
    .input('name', sql.NVarChar(100), change.name)
    .query('UPDATE dbo.Holidays SET HolidayDate = @date, Name = @name WHERE HolidayId = @id');
}

export async function deleteHoliday(id: number): Promise<void> {
  const request = await createRequest();
  await request.input('id', sql.Int, id).query('DELETE FROM dbo.Holidays WHERE HolidayId = @id');
}
