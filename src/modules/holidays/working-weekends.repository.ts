import { createRequest, dateParam, sql, type Queryable } from '../../db/pool';

export interface WorkingWeekendRow {
  WorkDate: Date;
  /** Null: every office. */
  OfficeId: number | null;
}

/**
 * Working Saturdays and Sundays in [from, to]. `officeIds` null lists every row; otherwise the company-wide ones and
 * those of the given offices.
 */
export async function listWorkingWeekends(
  from: string,
  to: string,
  officeIds: number[] | null = null,
): Promise<WorkingWeekendRow[]> {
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
        ? 'w.OfficeId IS NULL'
        : `(w.OfficeId IS NULL OR w.OfficeId IN (${names.join(', ')}))`;
  }
  const result = await request.query<WorkingWeekendRow>(
    `SELECT w.WorkDate, w.OfficeId FROM dbo.WorkingWeekends w
      WHERE w.WorkDate BETWEEN @from AND @to AND ${officeSql}
      ORDER BY w.WorkDate, w.OfficeId`,
  );
  return result.recordset;
}

/** Replaces the working weekend dates in [from, to] for one scope (`officeId` null: every office). */
export async function replaceWorkingWeekends(
  opts: { from: string; to: string; officeId: number | null; dates: string[]; createdBy: number },
  db: Queryable,
): Promise<void> {
  const del = db.request();
  await del
    .input('from', sql.Date, dateParam(opts.from))
    .input('to', sql.Date, dateParam(opts.to))
    .input('officeId', sql.Int, opts.officeId)
    .query(
      `DELETE FROM dbo.WorkingWeekends
        WHERE WorkDate BETWEEN @from AND @to
          AND ((@officeId IS NULL AND OfficeId IS NULL) OR OfficeId = @officeId)`,
    );
  for (const date of opts.dates) {
    await db
      .request()
      .input('date', sql.Date, dateParam(date))
      .input('officeId', sql.Int, opts.officeId)
      .input('createdBy', sql.Int, opts.createdBy)
      .query(
        `INSERT INTO dbo.WorkingWeekends (WorkDate, OfficeId, CreatedBy) VALUES (@date, @officeId, @createdBy)`,
      );
  }
}
