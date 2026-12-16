import { bindIntList, createRequest, sql, type Queryable } from '../../db/pool';
import { AppError } from '../../utils/AppError';
import type { AuthUser } from '../auth/auth.types';

/**
 * Which offices an admin may see and manage. The super admin sees every office; an admin sees their home office
 * plus the extra offices linked to them in UserOffices. Employees have no admin scope.
 *
 * `officeIds` is null for "every office", so callers can skip the filter entirely.
 */
export interface OfficeScope {
  officeIds: number[] | null;
}

export const ALL_OFFICES: OfficeScope = { officeIds: null };

/** Home office plus linked offices, in id order. */
export async function linkedOfficeIds(userId: number, db?: Queryable): Promise<number[]> {
  const request = await createRequest(db);
  const result = await request.input('userId', sql.Int, userId).query<{ OfficeId: number }>(
    `SELECT OfficeId FROM dbo.Users WHERE UserId = @userId
     UNION
     SELECT OfficeId FROM dbo.UserOffices WHERE UserId = @userId
     ORDER BY OfficeId`,
  );
  return result.recordset.map((r) => r.OfficeId);
}

/** Distinct home offices of these users. */
export async function homeOfficesOf(userIds: number[]): Promise<number[]> {
  const ids = [...new Set(userIds)];
  if (ids.length === 0) return [];
  const request = await createRequest();
  const list = bindIntList(request, 'user', ids);
  const result = await request.query<{ OfficeId: number }>(
    `SELECT DISTINCT OfficeId FROM dbo.Users WHERE UserId IN (${list})`,
  );
  return result.recordset.map((r) => r.OfficeId);
}

export async function scopeOf(actor: AuthUser): Promise<OfficeScope> {
  if (actor.role === 'SUPER_ADMIN') return ALL_OFFICES;
  return { officeIds: await linkedOfficeIds(actor.id) };
}

export function inScope(scope: OfficeScope, officeId: number): boolean {
  return scope.officeIds === null || scope.officeIds.includes(officeId);
}

export const outsideScope = () => AppError.forbidden('That office is not one you manage');

/**
 * Narrows a scope to one office when a filter is given (forbidden if it is outside the scope).
 * Returns null for "no filter", otherwise the office ids to filter by.
 */
export function officeFilter(scope: OfficeScope, officeId?: number): number[] | null {
  if (officeId === undefined) return scope.officeIds;
  if (!inScope(scope, officeId)) throw outsideScope();
  return [officeId];
}

/**
 * SQL for "`column` is one of `officeIds`", binding the ids on `request`. An empty list matches nothing;
 * null matches everything.
 */
export function officeClause(
  request: sql.Request,
  column: string,
  officeIds: number[] | null,
  paramPrefix = 'scopeOffice',
): string {
  if (officeIds === null) return '1 = 1';
  if (officeIds.length === 0) return '1 = 0';
  return `${column} IN (${bindIntList(request, paramPrefix, officeIds)})`;
}

/** Throws FORBIDDEN unless the user's home office is in the actor's scope (NOT_FOUND if there is no such user). */
export async function assertUserInScope(actor: AuthUser, userId: number, db?: Queryable): Promise<void> {
  if (actor.role === 'SUPER_ADMIN') return;
  const scope = await scopeOf(actor);
  const request = await createRequest(db);
  const result = await request
    .input('userId', sql.Int, userId)
    .query<{ OfficeId: number }>('SELECT OfficeId FROM dbo.Users WHERE UserId = @userId');
  const row = result.recordset[0];
  if (!row) throw AppError.notFound('User not found');
  if (!inScope(scope, row.OfficeId)) {
    throw AppError.forbidden('That person belongs to an office you do not manage');
  }
}

/** Active admins who manage the office (its admins and the super admin), e.g. to tell them about a sign-up. */
export async function adminIdsForOffice(officeId: number): Promise<number[]> {
  const request = await createRequest();
  const result = await request.input('officeId', sql.Int, officeId).query<{ UserId: number }>(
    `SELECT u.UserId FROM dbo.Users u
      WHERE u.IsActive = 1
        AND (u.Role = N'SUPER_ADMIN'
             OR (u.Role = N'ADMIN' AND (u.OfficeId = @officeId OR EXISTS (
                   SELECT 1 FROM dbo.UserOffices uo WHERE uo.UserId = u.UserId AND uo.OfficeId = @officeId))))`,
  );
  return result.recordset.map((r) => r.UserId);
}
