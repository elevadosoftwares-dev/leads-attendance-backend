import { fromDateColumn, isUniqueViolation, type Queryable } from '../../db/pool';
import { AppError } from '../../utils/AppError';
import { todayWorkDate } from '../../utils/time';
import type { AuthUser } from '../auth/auth.types';
import { HolidayCalendar } from '../holidays/holiday-calendar';
import { listHolidays } from '../holidays/holidays.repository';
import { assertUserInScope } from '../offices/office-scope';
import { findOfficeForUser } from '../offices/offices.repository';
import { leaveDays, type LeaveSpan } from './leave-days';
import * as repo from './leave-types.repository';
import type { CreateLeaveTypeInput, UpdateLeaveTypeInput } from './leave-types.schemas';
import { listActiveLeavesForUserInRange, type LeaveRow } from './leaves.repository';

/*
 * Leave types (Casual, Sick, Earned, Loss of Pay, ...). A type may give each employee a number of days per calendar
 * year; approved leave of that type uses them up, and a request may not ask for more than is left once other
 * pending requests are counted. Leave days are working days: weekends and holidays are free.
 */

export interface LeaveTypeDto {
  id: number;
  name: string;
  code: string;
  /** Days per calendar year; null means no limit. */
  annualDays: number | null;
  isPaid: boolean;
  isActive: boolean;
  sortOrder: number;
}

export interface LeaveBalanceDto {
  leaveType: LeaveTypeDto;
  year: number;
  /** Null: no limit. */
  allowance: number | null;
  /** Approved leave days in the year. */
  used: number;
  /** Days asked for by pending requests. */
  pending: number;
  /** allowance - used - pending; null when there is no limit. */
  available: number | null;
}

export function toLeaveTypeDto(row: repo.LeaveTypeRow): LeaveTypeDto {
  return {
    id: row.LeaveTypeId,
    name: row.Name,
    code: row.Code,
    annualDays: row.AnnualDays,
    isPaid: row.IsPaid,
    isActive: row.IsActive,
    sortOrder: row.SortOrder,
  };
}

const refuse = (field: string, message: string) =>
  AppError.validation(message, { fields: [{ field, message }] });

/** `2`, `2.5`, `1 day`/`2.5 days` style text. */
export const formatDays = (n: number) =>
  `${Number.isInteger(n) ? n : n.toFixed(1)} ${n === 1 ? 'day' : 'days'}`;

export async function listLeaveTypes(includeInactive = false): Promise<LeaveTypeDto[]> {
  return (await repo.listLeaveTypes(includeInactive)).map(toLeaveTypeDto);
}

function duplicateName(err: unknown): never {
  if (isUniqueViolation(err)) throw refuse('name', 'Another leave type already has that name or code');
  throw err;
}

export async function createLeaveType(input: CreateLeaveTypeInput): Promise<LeaveTypeDto> {
  let id: number;
  try {
    id = await repo.insertLeaveType({ ...input, isActive: true, sortOrder: await repo.nextSortOrder() });
  } catch (err) {
    duplicateName(err);
  }
  return toLeaveTypeDto((await repo.findLeaveType(id))!);
}

export async function updateLeaveType(id: number, input: UpdateLeaveTypeInput): Promise<LeaveTypeDto> {
  const row = await repo.findLeaveType(id);
  if (!row) throw AppError.notFound('Leave type not found');
  const merged = {
    name: input.name ?? row.Name,
    code: input.code ?? row.Code,
    annualDays: input.annualDays === undefined ? row.AnnualDays : input.annualDays,
    isPaid: input.isPaid ?? row.IsPaid,
    isActive: input.isActive ?? row.IsActive,
    sortOrder: input.sortOrder ?? row.SortOrder,
  };
  if (!merged.isActive && row.IsActive) {
    const active = await repo.listLeaveTypes();
    if (active.length === 1) throw refuse('isActive', 'Keep at least one leave type in use');
  }
  try {
    await repo.updateLeaveType(id, merged);
  } catch (err) {
    duplicateName(err);
  }
  return toLeaveTypeDto((await repo.findLeaveType(id))!);
}

/** The type a new leave gets: the one asked for (must be in use), or the first type in use. */
export async function resolveLeaveType(id: number | undefined, db?: Queryable): Promise<repo.LeaveTypeRow> {
  const row = id === undefined ? await repo.defaultLeaveType(db) : await repo.findLeaveType(id, db);
  if (!row || !row.IsActive) throw refuse('leaveTypeId', 'Choose a leave type that is in use');
  return row;
}

const spanOf = (l: LeaveRow): LeaveSpan => ({
  fromDate: fromDateColumn(l.FromDate),
  toDate: fromDateColumn(l.ToDate),
  halfDay: l.HalfDay,
});

/** The approved and pending days each type uses in a year, for one employee. */
async function usage(
  userId: number,
  officeId: number | null,
  year: number,
  db?: Queryable,
  excludeLeaveId?: number,
) {
  const from = `${year}-01-01`;
  const to = `${year}-12-31`;
  const [leaves, holidays] = await Promise.all([
    listActiveLeavesForUserInRange(userId, from, to, db),
    listHolidays(from, to),
  ]);
  const calendar = new HolidayCalendar(holidays);
  const byType = new Map<number, { used: number; pending: number }>();
  for (const l of leaves) {
    if (l.LeaveId === excludeLeaveId) continue;
    const days = leaveDays(spanOf(l), officeId, calendar, from, to);
    const entry = byType.get(l.LeaveTypeId) ?? { used: 0, pending: 0 };
    if (l.Status === 'APPROVED') entry.used += days;
    else entry.pending += days;
    byType.set(l.LeaveTypeId, entry);
  }
  return { byType, calendar };
}

/**
 * Refuses leave that would take more of its type than the year allows. `countPending` also counts the employee's
 * other pending requests (for a request); approvals count only approved leave.
 */
export async function assertBalance(opts: {
  userId: number;
  officeId: number | null;
  type: repo.LeaveTypeRow;
  daysByYear: Map<number, number>;
  countPending: boolean;
  excludeLeaveId?: number;
  db?: Queryable;
}): Promise<void> {
  if (opts.type.AnnualDays === null) return;
  for (const [year, need] of opts.daysByYear) {
    const { byType } = await usage(opts.userId, opts.officeId, year, opts.db, opts.excludeLeaveId);
    const u = byType.get(opts.type.LeaveTypeId) ?? { used: 0, pending: 0 };
    const taken = u.used + (opts.countPending ? u.pending : 0);
    const left = Math.max(0, opts.type.AnnualDays - taken);
    if (need > left) {
      const pendingNote =
        opts.countPending && u.pending > 0 ? ` (${formatDays(u.pending)} already requested)` : '';
      throw AppError.validation(
        `Not enough ${opts.type.Name} left for ${year}: ${formatDays(left)} left${pendingNote}, this leave needs ${formatDays(need)}.`,
        {
          fields: [
            { field: 'leaveTypeId', message: `${formatDays(left)} of ${opts.type.Name} left for ${year}` },
          ],
          available: left,
          needed: need,
          year,
        },
      );
    }
  }
}

/** Every type in use (and any retired type the employee used this year) with the year's allowance and usage. */
export async function leaveBalances(userId: number, year?: number): Promise<LeaveBalanceDto[]> {
  const y = year ?? Number(todayWorkDate().slice(0, 4));
  const office = await findOfficeForUser(userId);
  const [types, { byType }] = await Promise.all([
    repo.listLeaveTypes(true),
    usage(userId, office?.OfficeId ?? null, y),
  ]);
  return types
    .filter((t) => t.IsActive || byType.has(t.LeaveTypeId))
    .map((t) => {
      const u = byType.get(t.LeaveTypeId) ?? { used: 0, pending: 0 };
      return {
        leaveType: toLeaveTypeDto(t),
        year: y,
        allowance: t.AnnualDays,
        used: u.used,
        pending: u.pending,
        available: t.AnnualDays === null ? null : Math.max(0, t.AnnualDays - u.used - u.pending),
      };
    });
}

/** An employee's balances, for an admin who manages them. */
export async function leaveBalancesFor(
  actor: AuthUser,
  userId: number,
  year?: number,
): Promise<LeaveBalanceDto[]> {
  await assertUserInScope(actor, userId);
  return leaveBalances(userId, year);
}
