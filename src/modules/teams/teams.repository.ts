import { bindIntList, createRequest, sql, type Queryable } from '../../db/pool';
import { officeClause } from '../offices/office-scope';

export interface TeamRow {
  TeamId: number;
  Name: string;
  OfficeId: number;
  OfficeName: string;
  IsActive: boolean;
  CreatedUtc: Date;
}

export interface TeamMemberRow {
  TeamId: number;
  UserId: number;
  Name: string;
  IsActive: boolean;
}

const TEAM_SELECT = `
  SELECT t.TeamId, t.Name, t.OfficeId, o.Name AS OfficeName, t.IsActive, t.CreatedUtc
    FROM dbo.Teams t JOIN dbo.Offices o ON o.OfficeId = t.OfficeId`;

export async function listTeams(officeIds: number[] | null): Promise<TeamRow[]> {
  const request = await createRequest();
  const offices = officeClause(request, 't.OfficeId', officeIds);
  const result = await request.query<TeamRow>(
    `${TEAM_SELECT} WHERE t.IsActive = 1 AND ${offices} ORDER BY t.Name, t.TeamId`,
  );
  return result.recordset;
}

export async function findTeam(teamId: number, db?: Queryable): Promise<TeamRow | null> {
  const request = await createRequest(db);
  const result = await request
    .input('teamId', sql.Int, teamId)
    .query<TeamRow>(`${TEAM_SELECT} WHERE t.TeamId = @teamId`);
  return result.recordset[0] ?? null;
}

/** Members per team, alphabetically (removed accounts included, flagged by IsActive). */
export async function listMembers(teamIds: number[], db?: Queryable): Promise<Map<number, TeamMemberRow[]>> {
  const map = new Map<number, TeamMemberRow[]>();
  if (teamIds.length === 0) return map;
  const request = await createRequest(db);
  const list = bindIntList(request, 'team', teamIds);
  const result = await request.query<TeamMemberRow>(
    `SELECT m.TeamId, u.UserId, u.Name, u.IsActive
       FROM dbo.TeamMembers m JOIN dbo.Users u ON u.UserId = m.UserId
      WHERE m.TeamId IN (${list})
      ORDER BY u.Name, u.UserId`,
  );
  for (const row of result.recordset) {
    const rows = map.get(row.TeamId) ?? [];
    rows.push(row);
    map.set(row.TeamId, rows);
  }
  return map;
}

export async function insertTeam(
  team: { name: string; officeId: number; createdBy: number },
  db: Queryable,
): Promise<number> {
  const request = await createRequest(db);
  const result = await request
    .input('name', sql.NVarChar(100), team.name)
    .input('officeId', sql.Int, team.officeId)
    .input('createdBy', sql.Int, team.createdBy)
    .query<{ id: number }>(
      `INSERT INTO dbo.Teams (Name, OfficeId, CreatedBy) OUTPUT INSERTED.TeamId AS id
       VALUES (@name, @officeId, @createdBy)`,
    );
  return result.recordset[0]!.id;
}

export async function updateTeam(
  teamId: number,
  changes: { name?: string; officeId?: number },
  db: Queryable,
): Promise<void> {
  const request = await createRequest(db);
  await request
    .input('teamId', sql.Int, teamId)
    .input('name', sql.NVarChar(100), changes.name ?? null)
    .input('officeId', sql.Int, changes.officeId ?? null)
    .query(
      `UPDATE dbo.Teams
          SET Name = COALESCE(@name, Name), OfficeId = COALESCE(@officeId, OfficeId), UpdatedUtc = SYSUTCDATETIME()
        WHERE TeamId = @teamId`,
    );
}

export async function setMembers(teamId: number, userIds: number[], db: Queryable): Promise<void> {
  const request = await createRequest(db);
  await request.input('teamId', sql.Int, teamId).query('DELETE FROM dbo.TeamMembers WHERE TeamId = @teamId');
  for (const userId of userIds) {
    const insert = await createRequest(db);
    await insert
      .input('teamId', sql.Int, teamId)
      .input('userId', sql.Int, userId)
      .query('INSERT INTO dbo.TeamMembers (TeamId, UserId) VALUES (@teamId, @userId)');
  }
}

/** Takes a user out of every team (teams hold employees only). Returns the teams they left. */
export async function removeUserFromTeams(userId: number, db: Queryable): Promise<number[]> {
  const request = await createRequest(db);
  const result = await request
    .input('userId', sql.Int, userId)
    .query<{ TeamId: number }>('DELETE FROM dbo.TeamMembers OUTPUT DELETED.TeamId WHERE UserId = @userId');
  return result.recordset.map((r) => r.TeamId);
}

export async function deactivateTeam(teamId: number): Promise<void> {
  const request = await createRequest();
  await request
    .input('teamId', sql.Int, teamId)
    .query('UPDATE dbo.Teams SET IsActive = 0, UpdatedUtc = SYSUTCDATETIME() WHERE TeamId = @teamId');
}
