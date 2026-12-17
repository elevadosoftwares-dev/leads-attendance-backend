import bcrypt from 'bcrypt';
import { fromTimeColumn, isUniqueViolation, withTransaction } from '../../db/pool';
import { realtime } from '../../services/realtime.service';
import { AppError } from '../../utils/AppError';
import { assertShiftOrder } from '../../utils/shift';
import * as authRepo from '../auth/auth.repository';
import { BCRYPT_COST, emailTaken, requireActiveOffice } from '../auth/auth.service';
import type { AuthUser, Role } from '../auth/auth.types';
import * as deviceRepo from '../attendance/device.repository';
import * as devicesRepo from '../devices/devices.repository';
import { assertUserInScope, inScope, officeFilter, outsideScope, scopeOf } from '../offices/office-scope';
import * as officesRepo from '../offices/offices.repository';
import * as teamsRepo from '../teams/teams.repository';
import { toAdminUserDto, type AdminUserDto } from './users.mapper';
import * as usersRepo from './users.repository';
import type { UserRow, UserStatus } from './users.repository';
import type { ApproveUserInput, CreateUserInput, UpdateUserInput } from './users.schemas';

/*
 * Who may do what:
 * - ADMIN manages EMPLOYEE accounts: create, approve / reject sign-ups, rename, remove, reactivate.
 * - SUPER_ADMIN can do all of that, and is the only one who may create, promote, demote or remove admins and
 *   set anyone's shift start and end. (Office location and hours live in the offices module, also super admin only.)
 * - The SUPER_ADMIN account itself is never changed through these endpoints, except renaming yourself.
 * - Nobody changes their own role or removes themselves.
 */

const refuse = (field: string, message: string) =>
  AppError.validation(message, { fields: [{ field, message }] });

function requireSuperAdmin(actor: AuthUser, what: string): void {
  if (actor.role !== 'SUPER_ADMIN') throw AppError.forbidden(`Only the super admin can ${what}`);
}

interface ShiftInput {
  shiftStart?: string;
  shiftEnd?: string;
}

function requireSuperAdminForShift(actor: AuthUser, input: ShiftInput): void {
  if (input.shiftStart !== undefined || input.shiftEnd !== undefined)
    requireSuperAdmin(actor, 'set shift times');
}

/** Checks the shift [user] will have once [input] is applied over their current times. */
function assertUserShift(user: UserRow, input: ShiftInput): void {
  if (input.shiftStart === undefined && input.shiftEnd === undefined) return;
  assertShiftOrder(
    input.shiftStart ?? fromTimeColumn(user.ShiftStart),
    input.shiftEnd ?? fromTimeColumn(user.ShiftEnd),
    'shiftEnd',
  );
}

/** Admins may manage employees; the super admin may also manage admins; nobody manages the super admin. */
function assertCanManage(actor: AuthUser, target: UserRow): void {
  if (target.Role === 'SUPER_ADMIN') throw AppError.forbidden('The super admin account cannot be changed');
  if (target.Role === 'ADMIN') requireSuperAdmin(actor, 'manage admin accounts');
}

/** The office (home or linked) must be active and one the actor manages. */
async function requireOfficeInScope(actor: AuthUser, officeId: number, field: string): Promise<void> {
  await requireActiveOffice(officeId, field);
  if (!inScope(await scopeOf(actor), officeId)) throw outsideScope();
}

async function checkLinkedOffices(
  actor: AuthUser,
  ids: number[] | undefined,
  homeId: number,
): Promise<number[] | undefined> {
  if (ids === undefined) return undefined;
  const unique = [...new Set(ids)].filter((id) => id !== homeId);
  for (const id of unique) await requireOfficeInScope(actor, id, 'linkedOfficeIds');
  return unique;
}

/** ACTIVE feeds the assignee dropdown; PENDING and INACTIVE feed the approval and removed-users screens. */
export async function listUsers(
  actor: AuthUser,
  query: { status: UserStatus; role?: Role; officeId?: number },
): Promise<AdminUserDto[]> {
  const officeIds = officeFilter(await scopeOf(actor), query.officeId);
  const rows = await usersRepo.listUsersByStatus(query.status, { role: query.role, officeIds });
  const linked = await officesRepo.listLinkedOffices(rows.map((r) => r.UserId));
  return rows.map((r) => toAdminUserDto(r, linked.get(r.UserId) ?? []));
}

export async function createUser(actor: AuthUser, input: CreateUserInput): Promise<AdminUserDto> {
  if (input.role === 'ADMIN') requireSuperAdmin(actor, 'create admins');
  requireSuperAdminForShift(actor, input);
  const homeId = input.officeId ?? (await officesRepo.findOfficeForUser(actor.id))?.OfficeId;
  const office = await requireActiveOffice(homeId);
  await requireOfficeInScope(actor, office.OfficeId, 'officeId');
  const linked = await checkLinkedOffices(actor, input.linkedOfficeIds, office.OfficeId);
  const shiftStart = input.shiftStart ?? fromTimeColumn(office.DefaultShiftStart);
  const shiftEnd = input.shiftEnd ?? fromTimeColumn(office.DefaultShiftEnd);
  assertShiftOrder(shiftStart, shiftEnd, 'shiftEnd');

  const passwordHash = await bcrypt.hash(input.password, BCRYPT_COST);
  let id: number;
  try {
    id = await withTransaction(async (tx) => {
      const userId = await usersRepo.insertUser(
        {
          name: input.name,
          email: input.email,
          passwordHash,
          role: input.role,
          officeId: office.OfficeId,
          shiftStart,
          shiftEnd,
          status: 'ACTIVE',
        },
        tx,
      );
      if (linked) await officesRepo.setLinkedOffices(userId, linked, tx);
      return userId;
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw emailTaken();
    throw err;
  }
  realtime.attendanceChanged(id);
  return requireUserDto(id);
}

export async function updateUser(
  actor: AuthUser,
  userId: number,
  input: UpdateUserInput,
): Promise<AdminUserDto> {
  requireSuperAdminForShift(actor, input);
  if (input.role !== undefined) requireSuperAdmin(actor, 'change roles');

  if (input.officeId !== undefined || input.linkedOfficeIds !== undefined) {
    requireSuperAdminFor(actor, input, userId);
  }
  await assertUserInScope(actor, userId);
  if (input.officeId !== undefined) await requireOfficeInScope(actor, input.officeId, 'officeId');
  const current = await usersRepo.findUserById(userId);
  const linked = await checkLinkedOffices(
    actor,
    input.linkedOfficeIds,
    input.officeId ?? current?.OfficeId ?? 0,
  );

  const before = await withTransaction(async (tx) => {
    const user = await usersRepo.findUserForUpdate(userId, tx);
    if (!user) throw AppError.notFound('User not found');
    if (user.UserId === actor.id) {
      if (input.role !== undefined) throw refuse('role', 'You cannot change your own role');
    } else {
      assertCanManage(actor, user);
    }
    assertUserShift(user, input);
    const { linkedOfficeIds: _linked, ...changes } = input;
    await usersRepo.updateUser(userId, changes, tx);
    // Teams hold employees: a promoted employee leaves their teams. Their tasks stay with them ("My tasks").
    if (user.Role === 'EMPLOYEE' && input.role === 'ADMIN') await teamsRepo.removeUserFromTeams(userId, tx);
    if (linked !== undefined) await officesRepo.setLinkedOffices(userId, linked, tx);
    // A new home office is never also a linked one.
    else if (input.officeId !== undefined) {
      const existing = (await officesRepo.listLinkedOffices([userId], tx)).get(userId) ?? [];
      await officesRepo.setLinkedOffices(
        userId,
        existing.map((o) => o.id).filter((id) => id !== input.officeId),
        tx,
      );
    }
    return user;
  });

  if (before.Role === 'ADMIN' && input.role === 'EMPLOYEE') realtime.disconnectUser(userId);
  realtime.attendanceChanged(userId);
  return requireUserDto(userId);
}

export async function approveUser(
  actor: AuthUser,
  userId: number,
  input: ApproveUserInput = {},
): Promise<AdminUserDto> {
  const { officeId, linkedOfficeIds, ...shift } = input;
  requireSuperAdminForShift(actor, shift);
  await assertUserInScope(actor, userId);
  if (officeId !== undefined) await requireOfficeInScope(actor, officeId, 'officeId');
  const current = await usersRepo.findUserById(userId);
  const linked = await checkLinkedOffices(actor, linkedOfficeIds, officeId ?? current?.OfficeId ?? 0);
  await withTransaction(async (tx) => {
    const user = await usersRepo.findUserForUpdate(userId, tx);
    if (!user) throw AppError.notFound('User not found');
    if (user.Status !== 'PENDING') throw refuse('status', 'Only pending sign-ups can be approved');
    assertUserShift(user, shift);
    if (shift.shiftStart || shift.shiftEnd || officeId) {
      await usersRepo.updateUser(userId, { ...shift, officeId }, tx);
    }
    if (linked !== undefined) await officesRepo.setLinkedOffices(userId, linked, tx);
    await usersRepo.setUserStatus(userId, 'ACTIVE', tx);
  });
  realtime.attendanceChanged(userId);
  return requireUserDto(userId);
}

/** Rejecting deletes the sign-up outright, so the person may register again later. */
export async function rejectUser(actor: AuthUser, userId: number): Promise<void> {
  const user = await usersRepo.findUserById(userId);
  if (!user) throw AppError.notFound('User not found');
  await assertUserInScope(actor, userId);
  if (user.Status !== 'PENDING' || !(await usersRepo.deletePendingUser(userId))) {
    throw refuse('status', 'Only pending sign-ups can be rejected');
  }
}

/**
 * Removes a user from the system without deleting their history: they can no longer sign in, every
 * session and device is dropped at once, and they disappear from dashboards and assignee lists.
 */
export async function deactivateUser(actor: AuthUser, userId: number): Promise<AdminUserDto> {
  await assertUserInScope(actor, userId);
  await withTransaction(async (tx) => {
    const user = await usersRepo.findUserForUpdate(userId, tx);
    if (!user) throw AppError.notFound('User not found');
    if (user.UserId === actor.id) throw refuse('id', 'You cannot remove your own account');
    assertCanManage(actor, user);
    if (user.Status !== 'ACTIVE') throw refuse('status', 'Only active users can be removed');
    await usersRepo.setUserStatus(userId, 'INACTIVE', tx);
    await authRepo.revokeAllRefreshTokens(userId, tx);
    await devicesRepo.deleteTokensForUser(userId, tx);
  });
  realtime.disconnectUser(userId);
  realtime.attendanceChanged(userId);
  return requireUserDto(userId);
}

export async function reactivateUser(actor: AuthUser, userId: number): Promise<AdminUserDto> {
  await assertUserInScope(actor, userId);
  await withTransaction(async (tx) => {
    const user = await usersRepo.findUserForUpdate(userId, tx);
    if (!user) throw AppError.notFound('User not found');
    assertCanManage(actor, user);
    if (user.Status !== 'INACTIVE') throw refuse('status', 'Only removed users can be reactivated');
    await usersRepo.setUserStatus(userId, 'ACTIVE', tx);
  });
  realtime.attendanceChanged(userId);
  return requireUserDto(userId);
}

/**
 * Forgets the person's registered phone, e.g. after they changed phones: the next phone they clock in from
 * becomes the registered one. Admins may do this for employees they manage; the super admin also for admins.
 */
export async function resetDevice(actor: AuthUser, userId: number): Promise<AdminUserDto> {
  await assertUserInScope(actor, userId);
  await withTransaction(async (tx) => {
    const user = await usersRepo.findUserForUpdate(userId, tx);
    if (!user) throw AppError.notFound('User not found');
    assertCanManage(actor, user);
    await deviceRepo.clearDevice(userId, tx);
  });
  return requireUserDto(userId);
}

async function requireUserDto(userId: number): Promise<AdminUserDto> {
  const user = await usersRepo.findUserById(userId);
  if (!user) throw AppError.notFound('User not found');
  const linked = await officesRepo.listLinkedOffices([userId]);
  return toAdminUserDto(user, linked.get(userId) ?? []);
}

/**
 * Moving someone between offices: an admin may move employees between offices they manage; only the super admin
 * changes which offices an admin manages.
 */
function requireSuperAdminFor(actor: AuthUser, _input: UpdateUserInput, userId: number): void {
  if (actor.id === userId) requireSuperAdmin(actor, 'change your own offices');
}
