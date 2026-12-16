import { createRequest, sql, type Queryable } from '../../db/pool';

/** Company-wide settings (a single row). */
export interface CompanySettingsRow {
  Timezone: string;
  UpdatedUtc: Date;
}

export async function getCompanySettings(db?: Queryable): Promise<CompanySettingsRow | null> {
  const request = await createRequest(db);
  const result = await request.query<CompanySettingsRow>(
    'SELECT Timezone, UpdatedUtc FROM dbo.CompanySettings WHERE Id = 1',
  );
  return result.recordset[0] ?? null;
}

export async function setCompanyTimezoneRow(timezone: string, db?: Queryable): Promise<void> {
  const request = await createRequest(db);
  await request.input('tz', sql.NVarChar(64), timezone).query(
    `MERGE dbo.CompanySettings AS t
     USING (SELECT 1 AS Id) AS s ON t.Id = s.Id
     WHEN MATCHED THEN UPDATE SET Timezone = @tz, UpdatedUtc = SYSUTCDATETIME()
     WHEN NOT MATCHED THEN INSERT (Id, Timezone) VALUES (1, @tz);`,
  );
}
