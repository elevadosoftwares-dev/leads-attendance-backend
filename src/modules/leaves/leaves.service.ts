import { fromDateColumn, withTransaction, type Queryable } from '../../db/pool';
import { pushService } from '../../services/push.service';
import { realtime } from '../../services/realtime.service';
import { AppError } from '../../utils/AppError';
import { isoUtc, todayWorkDate } from '../../utils/time';
import type { AuthUser } from '../auth/auth.types';
import { holidayCalendar, HolidayCalendar } from '../holidays/holiday-calendar';
import { adminIdsForOffice, assertUserInScope, officeFilter, scopeOf } from '../offices/office-scope';
import { findOfficeForUser } from '../offices/offices.repository';
import { userRef, type UserRef } from '../users/users.mapper';
import { findUserById } from '../users/users.repository';
import { leaveDays, leaveDaysByYear, type LeaveSpan } from './leave-days';
import { assertBalance, formatDays, resolveLeaveType } from './leave-types.service';
import * as repo from './leaves.repository';
import type { LeaveStatus } from './leaves.repository';
import type {
  CreateLeaveInput,
  ListLeavesQuery,
  RequestLeaveInput,
  UpdateLeaveInput,
} from './leaves.schemas';

/*
 * Leave lifecycle:
 * - An admin records leave for an employee: APPROVED at once.
 * - An employee requests leave from today on: PENDING until an admin approves or rejects it.
 * - An admin may cancel pending or approved leave that hasn't ended; the employee may withdraw their own pending
 *   leave, or approved leave that hasn't started. Cancelled rows are kept.
 * Only APPROVED leave counts as "on leave" (dashboard, live attendance, shift reminders, history).
 *
 * Every leave has a type. A one-day leave may be a half day (AM or PM). Leave days are working days for the
 * employee's office (weekends and holidays are free), and a type with a yearly allowance cannot be overdrawn: a
 * request counts the employee's other pending requests too, an approval only approved leave.
 */

export interface LeaveDto {
  id: number;
  userId: number;
  user: UserRef;
  fromDate: string;
  toDate: string;
  /** Calendar days, both ends included. */
  days: number;
  /** Leave days it uses: working days for the employee's office (weekends and holidays are free), 0.5 for a half day. */
  leaveDays: number;
  leaveType: { id: number; name: string; code: string; isPaid: boolean };
  /** `AM` or `PM` for a half day; null for whole days. */
  halfDay: 'AM' | 'PM' | null;
  reason: string;
  status: LeaveStatus;
  createdUtc: string;
  createdBy: { id: number; name: string };
  reviewedBy: { id: number; name: string } | null;
  reviewedUtc: string | null;
  reviewNote: string | null;
}

const DAY_MS = 86_400_000;

const spanOf = (row: repo.LeaveRow): LeaveSpan => ({
  fromDate: fromDateColumn(row.FromDate),
  toDate: fromDateColumn(row.ToDate),
  halfDay: row.HalfDay,
});

export function toLeaveDto(row: repo.LeaveRow, calendar: HolidayCalendar): LeaveDto {
  const span = spanOf(row);
  const { fromDate, toDate } = span;
  return {
    id: row.LeaveId,
    userId: row.UserId,
    user: userRef(row.UserId, row.UserName),
    fromDate,
    toDate,
    days: Math.round((Date.parse(toDate) - Date.parse(fromDate)) / DAY_MS) + 1,
    leaveDays: leaveDays(span, row.OfficeId, calendar),
    leaveType: {
      id: row.LeaveTypeId,
      name: row.LeaveTypeName,
      code: row.LeaveTypeCode,
      isPaid: row.LeaveTypeIsPaid,
    },
    halfDay: row.HalfDay,
    reason: row.Reason,
    status: row.Status,
    createdUtc: isoUtc(row.CreatedUtc),
    createdBy: { id: row.CreatedBy, name: row.CreatedByName },
    reviewedBy: row.ReviewedBy === null ? null : { id: row.ReviewedBy, name: row.ReviewedByName ?? '' },
    reviewedUtc: isoUtc(row.ReviewedUtc),
    reviewNote: row.ReviewNote,
  };
}

/** DTOs for several leaves, with one holiday lookup covering all of them. */
export async function toLeaveDtos(rows: repo.LeaveRow[]): Promise<LeaveDto[]> {
  if (rows.length === 0) return [];
  const spans = rows.map(spanOf);
  const from = spans.reduce((m, s) => (s.fromDate < m ? s.fromDate : m), spans[0]!.fromDate);
  const to = spans.reduce((m, s) => (s.toDate > m ? s.toDate : m), spans[0]!.toDate);
  const calendar = await holidayCalendar(from, to);
  return rows.map((r) => toLeaveDto(r, calendar));
}

const refuse = (field: string, message: string) =>
  AppError.validation(message, { fields: [{ field, message }] });

const covers = (leave: { fromDate: string; toDate: string }, date: string) =>
  leave.fromDate <= date && date <= leave.toDate;

const HALF = { AM: 'morning', PM: 'afternoon' } as const;

/** `Casual Leave, 2026-12-22 to 2026-12-24` / `Sick Leave, 2026-12-22 (morning)`. */
const dateLabel = (leave: LeaveDto) =>
  `${leave.leaveType.name}, ${
    leave.fromDate === leave.toDate ? leave.fromDate : `${leave.fromDate} to ${leave.toDate}`
  }${leave.halfDay ? ` (${HALF[leave.halfDay]})` : ''}`;

async function requireEmployee(userId: number) {
  const user = await findUserById(userId);
  if (!user || !user.IsActive || user.Role !== 'EMPLOYEE') {
    throw AppError.validation('User must be an active employee', {
      fields: [{ field: 'userId', message: 'must be an active employee' }],
    });
  }
  return user;
}

/**
 * Vets a leave's days for its type: they must fit the year's allowance.
 * `countPending` also counts the employee's other pending requests (a request, or an edit of one).
 */
async function checkDays(opts: {
  userId: number;
  span: LeaveSpan;
  type: Awaited<ReturnType<typeof resolveLeaveType>>;
  countPending: boolean;
  excludeLeaveId?: number;
  db: Queryable;
}): Promise<void> {
  if (opts.span.halfDay && opts.span.fromDate !== opts.span.toDate) {
    throw refuse('halfDay', 'A half day must be a single date');
  }
  const office = await findOfficeForUser(opts.userId, opts.db);
  const officeId = office?.OfficeId ?? null;
  const calendar = await holidayCalendar(opts.span.fromDate, opts.span.toDate);
  // Dates that are all weekends or holidays use no days (the app warns); there is nothing to check.
  const byYear = leaveDaysByYear(opts.span, officeId, calendar);
  await assertBalance({
    userId: opts.userId,
    officeId,
    type: opts.type,
    daysByYear: byYear,
    countPending: opts.countPending,
    excludeLeaveId: opts.excludeLeaveId,
    db: opts.db,
  });
}

async function insertChecked(
  leave: Omit<repo.NewLeave, 'leaveTypeId' | 'halfDay'> & {
    leaveTypeId?: number;
    halfDay?: 'AM' | 'PM' | null;
  },
): Promise<number> {
  return withTransaction(async (tx) => {
    const type = await resolveLeaveType(leave.leaveTypeId, tx);
    const halfDay = leave.halfDay ?? null;
    if (await repo.hasOverlappingLeave(leave.userId, leave.fromDate, leave.toDate, tx)) {
      throw refuse('fromDate', 'This leave overlaps an existing leave for the user');
    }
    await checkDays({
      userId: leave.userId,
      span: { fromDate: leave.fromDate, toDate: leave.toDate, halfDay },
      type,
      countPending: leave.status === 'PENDING',
      db: tx,
    });
    return repo.insertLeave({ ...leave, leaveTypeId: type.LeaveTypeId, halfDay }, tx);
  });
}

async function requireLeaveDto(leaveId: number): Promise<LeaveDto> {
  const row = await repo.findLeave(leaveId);
  if (!row) throw AppError.notFound('Leave not found');
  return (await toLeaveDtos([row]))[0]!;
}

/** Tells the dashboard about the change, and refreshes the employee's live row if the leave covers today. */
function announce(leave: LeaveDto): void {
  realtime.leaveChanged(leave);
  if (covers(leave, todayWorkDate())) realtime.attendanceChanged(leave.userId);
}

// ---- admin

/** Tells the admins who manage the employee's office (and the super admin). */
async function notifyAdminsOf(userId: number, message: Parameters<typeof pushService.notifyUsers>[1]) {
  const office = await findOfficeForUser(userId);
  if (!office) return;
  await pushService.notifyUsers(await adminIdsForOffice(office.OfficeId), message);
}

export async function listLeaves(actor: AuthUser, query: ListLeavesQuery): Promise<LeaveDto[]> {
  const officeIds = officeFilter(await scopeOf(actor), query.officeId);
  const rows = query.date
    ? await repo.listLeavesCovering(query.date, officeIds)
    : await repo.listLeavesByStatus(query.status ?? 'APPROVED', todayWorkDate(), officeIds);
  return toLeaveDtos(rows);
}

export async function recordLeave(actor: AuthUser, input: CreateLeaveInput): Promise<LeaveDto> {
  const adminId = actor.id;
  await requireEmployee(input.userId);
  await assertUserInScope(actor, input.userId);
  const id = await insertChecked({
    ...input,
    createdBy: adminId,
    status: 'APPROVED',
    reviewedBy: adminId,
  });
  const leave = await requireLeaveDto(id);
  announce(leave);
  void pushService.notifyUsers([leave.userId], {
    title: 'Leave recorded',
    body: `${dateLabel(leave)}: ${leave.reason}`,
    data: { type: 'LEAVE', leaveId: String(leave.id) },
  });
  return leave;
}

/** Approves, rejects or cancels a leave as an admin. */
async function review(
  actor: AuthUser,
  leaveId: number,
  to: 'APPROVED' | 'REJECTED' | 'CANCELLED',
  note: string | null,
): Promise<LeaveDto> {
  const adminId = actor.id;
  const existing = await repo.findLeave(leaveId);
  if (!existing) throw AppError.notFound('Leave not found');
  await assertUserInScope(actor, existing.UserId);
  await withTransaction(async (tx) => {
    const row = await repo.findLeaveForUpdate(leaveId, tx);
    if (!row) throw AppError.notFound('Leave not found');
    if (to === 'CANCELLED') {
      if (row.Status !== 'PENDING' && row.Status !== 'APPROVED') {
        throw refuse('status', 'Only pending or approved leave can be cancelled');
      }
      if (fromDateColumn(row.ToDate) < todayWorkDate())
        throw refuse('status', 'Leave that has ended cannot be cancelled');
    } else if (row.Status !== 'PENDING') {
      throw refuse('status', 'Only pending leave requests can be approved or rejected');
    }
    if (to === 'APPROVED') {
      // Approving takes the days: they must still fit the year's allowance.
      await checkDays({
        userId: row.UserId,
        span: spanOf(row),
        type: await resolveLeaveType(row.LeaveTypeId, tx).catch(() => {
          throw refuse('leaveTypeId', `${row.LeaveTypeName} is no longer in use; change the type first`);
        }),
        countPending: false,
        excludeLeaveId: leaveId,
        db: tx,
      });
    }
    await repo.setLeaveStatus(leaveId, { status: to, reviewedBy: adminId, note }, tx);
  });
  const leave = await requireLeaveDto(leaveId);
  announce(leave);
  const title = {
    APPROVED: 'Leave approved',
    REJECTED: 'Leave request rejected',
    CANCELLED: 'Leave cancelled',
  }[to];
  void pushService.notifyUsers([leave.userId], {
    title,
    body: note ? `${dateLabel(leave)}: ${note}` : dateLabel(leave),
    data: { type: 'LEAVE', leaveId: String(leave.id) },
  });
  return leave;
}

export const approveLeave = (actor: AuthUser, leaveId: number, note?: string) =>
  review(actor, leaveId, 'APPROVED', note ?? null);

export const rejectLeave = (actor: AuthUser, leaveId: number, note?: string) =>
  review(actor, leaveId, 'REJECTED', note ?? null);

export const cancelLeave = (actor: AuthUser, leaveId: number, note?: string) =>
  review(actor, leaveId, 'CANCELLED', note ?? null);

/**
 * Applies an edit inside a transaction: the merged dates must stay ordered, not overlap another pending or approved
 * leave of the same person, and fit the type's allowance. `check` vets the row (status, owner) before anything
 * changes.
 */
async function applyEdit(
  leaveId: number,
  input: UpdateLeaveInput,
  check: (row: repo.LeaveRow, merged: { fromDate: string; toDate: string }) => void,
): Promise<repo.LeaveRow> {
  return withTransaction(async (tx) => {
    const row = await repo.findLeaveForUpdate(leaveId, tx);
    if (!row) throw AppError.notFound('Leave not found');
    const fromDate = input.fromDate ?? fromDateColumn(row.FromDate);
    const toDate = input.toDate ?? fromDateColumn(row.ToDate);
    // Spreading a half day over several dates makes it whole days again, unless a half day is asked for.
    const halfDay = input.halfDay !== undefined ? input.halfDay : fromDate === toDate ? row.HalfDay : null;
    const merged = {
      fromDate,
      toDate,
      reason: input.reason ?? row.Reason,
      leaveTypeId: input.leaveTypeId ?? row.LeaveTypeId,
      halfDay,
    };
    check(row, merged);
    if (merged.fromDate > merged.toDate) throw refuse('toDate', 'must be on or after fromDate');
    if (await repo.hasOverlappingLeave(row.UserId, merged.fromDate, merged.toDate, tx, leaveId)) {
      throw refuse('fromDate', 'This leave overlaps an existing leave for the user');
    }
    const type =
      input.leaveTypeId === undefined
        ? await resolveLeaveType(row.LeaveTypeId, tx).catch(() => null)
        : await resolveLeaveType(input.leaveTypeId, tx);
    if (type) {
      await checkDays({
        userId: row.UserId,
        span: merged,
        type,
        countPending: row.Status === 'PENDING',
        excludeLeaveId: leaveId,
        db: tx,
      });
    }
    await repo.updateLeave(leaveId, merged, tx);
    return row;
  });
}

/** An admin changes the dates, reason, type or half day of pending leave, or of approved leave that hasn't ended. */
export async function updateLeave(
  actor: AuthUser,
  leaveId: number,
  input: UpdateLeaveInput,
): Promise<LeaveDto> {
  const existing = await repo.findLeave(leaveId);
  if (!existing) throw AppError.notFound('Leave not found');
  await assertUserInScope(actor, existing.UserId);
  const before = toLeaveDto(existing, HolidayCalendar.EMPTY); // only its dates are used
  await applyEdit(leaveId, input, (row) => {
    if (row.Status !== 'PENDING' && row.Status !== 'APPROVED') {
      throw refuse('status', 'Only pending or approved leave can be changed');
    }
    if (fromDateColumn(row.ToDate) < todayWorkDate())
      throw refuse('status', 'Leave that has ended cannot be changed');
  });
  const leave = await requireLeaveDto(leaveId);
  announce(leave);
  if (covers(before, todayWorkDate()) && !covers(leave, todayWorkDate()))
    realtime.attendanceChanged(leave.userId);
  void pushService.notifyUsers([leave.userId], {
    title: 'Leave updated',
    body: `${dateLabel(leave)}: ${leave.reason}`,
    data: { type: 'LEAVE', leaveId: String(leave.id) },
  });
  return leave;
}

// ---- employee

export async function listMyLeaves(userId: number): Promise<LeaveDto[]> {
  return toLeaveDtos(await repo.listLeavesForUser(userId));
}

export async function requestLeave(userId: number, input: RequestLeaveInput): Promise<LeaveDto> {
  if (input.fromDate < todayWorkDate()) throw refuse('fromDate', 'Leave cannot start in the past');
  const id = await insertChecked({
    ...input,
    userId,
    createdBy: userId,
    status: 'PENDING',
    reviewedBy: null,
  });
  const leave = await requireLeaveDto(id);
  realtime.leaveChanged(leave);
  void notifyAdminsOf(userId, {
    title: 'Leave request',
    body: `${leave.user.name}: ${dateLabel(leave)}, ${formatDays(leave.leaveDays)} (${leave.reason})`,
    data: { type: 'LEAVE_REQUEST', leaveId: String(leave.id) },
  });
  return leave;
}

/** The employee changes their own pending request (it stays pending). */
export async function updateMyLeave(
  userId: number,
  leaveId: number,
  input: UpdateLeaveInput,
): Promise<LeaveDto> {
  await applyEdit(leaveId, input, (row, merged) => {
    if (row.UserId !== userId) throw AppError.notFound('Leave not found');
    if (row.Status !== 'PENDING') throw refuse('status', 'Only pending requests can be changed');
    if (merged.fromDate < todayWorkDate()) throw refuse('fromDate', 'Leave cannot start in the past');
  });
  const leave = await requireLeaveDto(leaveId);
  realtime.leaveChanged(leave);
  void notifyAdminsOf(userId, {
    title: 'Leave request changed',
    body: `${leave.user.name}: ${dateLabel(leave)} (${leave.reason})`,
    data: { type: 'LEAVE_REQUEST', leaveId: String(leave.id) },
  });
  return leave;
}

/** Withdraws the employee's own pending leave, or approved leave that hasn't started yet. */
export async function withdrawLeave(userId: number, leaveId: number): Promise<LeaveDto> {
  const wasApproved = await withTransaction(async (tx) => {
    const row = await repo.findLeaveForUpdate(leaveId, tx);
    if (!row || row.UserId !== userId) throw AppError.notFound('Leave not found');
    const started = fromDateColumn(row.FromDate) <= todayWorkDate();
    if (row.Status === 'APPROVED' && started) {
      throw refuse('status', 'Approved leave that has started can only be cancelled by an admin');
    }
    if (row.Status !== 'PENDING' && row.Status !== 'APPROVED') {
      throw refuse('status', 'Only pending or approved leave can be withdrawn');
    }
    await repo.setLeaveStatus(leaveId, { status: 'CANCELLED', reviewedBy: userId, note: null }, tx);
    return row.Status === 'APPROVED';
  });
  const leave = await requireLeaveDto(leaveId);
  realtime.leaveChanged(leave);
  if (wasApproved) {
    void notifyAdminsOf(userId, {
      title: 'Leave withdrawn',
      body: `${leave.user.name}: ${dateLabel(leave)}`,
      data: { type: 'LEAVE_REQUEST', leaveId: String(leave.id) },
    });
  }
  return leave;
}

/** Approved leave of the user overlapping [from, to] (the attendance history month). */
export async function approvedLeavesInRange(userId: number, from: string, to: string): Promise<LeaveDto[]> {
  return toLeaveDtos(await repo.listApprovedLeavesInRange(userId, from, to));
}
