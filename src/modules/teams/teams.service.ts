import { bindIntList, createRequest, withTransaction } from '../../db/pool';
import { AppError } from '../../utils/AppError';
import { initialsOf } from '../../utils/format';
import { isoUtc } from '../../utils/time';
import type { AuthUser } from '../auth/auth.types';
import { inScope, officeFilter, outsideScope, scopeOf, type OfficeScope } from '../offices/office-scope';
import { findOffice } from '../offices/offices.repository';
import * as repo from './teams.repository';
import type { CreateTeamInput, UpdateTeamInput } from './teams.schemas';

/*
 * Teams are named groups of employees, kept per office, used to assign a task to several people at once.
 * Admins manage the teams of the offices they manage; a team's members must be people they manage.
 */

export interface TeamDto {
  id: number;
  name: string;
  office: { id: number; name: string };
  members: { id: number; name: string; initials: string }[];
  createdUtc: string;
}

function toTeamDto(row: repo.TeamRow, members: repo.TeamMemberRow[]): TeamDto {
  return {
    id: row.TeamId,
    name: row.Name,
    office: { id: row.OfficeId, name: row.OfficeName },
    members: members
      .filter((m) => m.IsActive)
      .map((m) => ({ id: m.UserId, name: m.Name, initials: initialsOf(m.Name) })),
    createdUtc: isoUtc(row.CreatedUtc),
  };
}

const invalid = (field: string, message: string) =>
  AppError.validation(message, { fields: [{ field, message }] });

/**
 * Active employees (and admins, with `allowAdmins`) among `userIds` whose home office is in `scope`. Throws when
 * any id is not one, naming them.
 */
export async function requireAssignableEmployees(
  userIds: number[],
  scope: OfficeScope,
  field: string,
  opts: { allowAdmins?: boolean } = {},
): Promise<number[]> {
  const ids = [...new Set(userIds)];
  if (ids.length === 0) return [];
  const request = await createRequest();
  const list = bindIntList(request, 'user', ids);
  const result = await request.query<{ UserId: number; OfficeId: number }>(
    `SELECT UserId, OfficeId FROM dbo.Users
      WHERE UserId IN (${list}) AND IsActive = 1
        AND Role IN (N'EMPLOYEE'${opts.allowAdmins ? ", N'ADMIN'" : ''})`,
  );
  const ok = new Set(result.recordset.filter((r) => inScope(scope, r.OfficeId)).map((r) => r.UserId));
  const bad = ids.filter((id) => !ok.has(id));
  if (bad.length > 0) {
    const [many, one] = opts.allowAdmins
      ? ['employees or admins', 'employee or admin']
      : ['employees', 'employee'];
    throw AppError.validation(`Assignees must be active ${many} in offices you manage`, {
      fields: [{ field, message: `not an active ${one} you manage: ${bad.join(', ')}` }],
    });
  }
  return ids;
}

async function requireTeamInScope(actor: AuthUser, teamId: number): Promise<repo.TeamRow> {
  const team = await repo.findTeam(teamId);
  if (!team || !team.IsActive) throw AppError.notFound('Team not found');
  if (!inScope(await scopeOf(actor), team.OfficeId)) throw outsideScope();
  return team;
}

async function requireOfficeInScope(scope: OfficeScope, officeId: number): Promise<void> {
  const office = await findOffice(officeId);
  if (!office || !office.IsActive) throw invalid('officeId', 'must be an active office');
  if (!inScope(scope, officeId)) throw outsideScope();
}

async function teamDto(teamId: number): Promise<TeamDto> {
  const team = await repo.findTeam(teamId);
  if (!team) throw AppError.notFound('Team not found');
  const members = await repo.listMembers([teamId]);
  return toTeamDto(team, members.get(teamId) ?? []);
}

export async function listTeams(actor: AuthUser, officeId?: number): Promise<TeamDto[]> {
  const teams = await repo.listTeams(officeFilter(await scopeOf(actor), officeId));
  const members = await repo.listMembers(teams.map((t) => t.TeamId));
  return teams.map((t) => toTeamDto(t, members.get(t.TeamId) ?? []));
}

export async function getTeam(actor: AuthUser, teamId: number): Promise<TeamDto> {
  await requireTeamInScope(actor, teamId);
  return teamDto(teamId);
}

export async function createTeam(actor: AuthUser, input: CreateTeamInput): Promise<TeamDto> {
  const scope = await scopeOf(actor);
  await requireOfficeInScope(scope, input.officeId);
  const members = await requireAssignableEmployees(input.memberIds, scope, 'memberIds');
  const id = await withTransaction(async (tx) => {
    const teamId = await repo.insertTeam(
      { name: input.name, officeId: input.officeId, createdBy: actor.id },
      tx,
    );
    await repo.setMembers(teamId, members, tx);
    return teamId;
  });
  return teamDto(id);
}

export async function updateTeam(actor: AuthUser, teamId: number, input: UpdateTeamInput): Promise<TeamDto> {
  await requireTeamInScope(actor, teamId);
  const scope = await scopeOf(actor);
  if (input.officeId !== undefined) await requireOfficeInScope(scope, input.officeId);
  const members =
    input.memberIds === undefined
      ? undefined
      : await requireAssignableEmployees(input.memberIds, scope, 'memberIds');
  await withTransaction(async (tx) => {
    await repo.updateTeam(teamId, { name: input.name, officeId: input.officeId }, tx);
    if (members !== undefined) await repo.setMembers(teamId, members, tx);
  });
  return teamDto(teamId);
}

/** Removes a team from pickers; tasks already assigned through it keep their assignees and team name. */
export async function deleteTeam(actor: AuthUser, teamId: number): Promise<void> {
  await requireTeamInScope(actor, teamId);
  await repo.deactivateTeam(teamId);
}

/** The active members of a team the actor manages (for assigning a task to it). */
export async function teamMemberIds(actor: AuthUser, teamId: number): Promise<number[]> {
  await requireTeamInScope(actor, teamId);
  const members = (await repo.listMembers([teamId])).get(teamId) ?? [];
  return members.filter((m) => m.IsActive).map((m) => m.UserId);
}
