import { fromDateColumn, isUniqueViolation } from '../../db/pool';
import { realtime } from '../../services/realtime.service';
import { AppError } from '../../utils/AppError';
import { todayWorkDate } from '../../utils/time';
import type { AuthUser } from '../auth/auth.types';
import { inScope, officeFilter, outsideScope, scopeOf } from '../offices/office-scope';
import { findOfficeForUser } from '../offices/offices.repository';
import * as repo from './holidays.repository';
import type { CreateHolidayInput, ListHolidaysQuery, UpdateHolidayInput } from './holidays.schemas';

/*
 * Holidays are dates that are not working days: for every office (set by the super admin) or for one office (set by
 * the super admin or an admin of that office). Nobody is absent on a holiday and leave does not use up days on it.
 */

export interface HolidayDto {
  id: number;
  date: string;
  name: string;
  /** Null: every office. */
  office: { id: number; name: string } | null;
}

export function toHolidayDto(row: repo.HolidayRow): HolidayDto {
  return {
    id: row.HolidayId,
    date: fromDateColumn(row.HolidayDate),
    name: row.Name,
    office: row.OfficeId === null ? null : { id: row.OfficeId, name: row.OfficeName ?? '' },
  };
}

const yearRange = (year?: number) => {
  const y = year ?? Number(todayWorkDate().slice(0, 4));
  return { from: `${y}-01-01`, to: `${y}-12-31` };
};

const duplicate = () =>
  AppError.validation('There is already a holiday on that date', {
    fields: [{ field: 'date', message: 'There is already a holiday on that date' }],
  });

/** The holidays of a year that apply to the offices the admin manages (or to one of them). */
export async function listHolidays(actor: AuthUser, query: ListHolidaysQuery): Promise<HolidayDto[]> {
  const { from, to } = yearRange(query.year);
  const officeIds = officeFilter(await scopeOf(actor), query.officeId);
  return (await repo.listHolidays(from, to, officeIds)).map(toHolidayDto);
}

/** The holidays of a year that apply to the employee's office. */
export async function listMyHolidays(userId: number, year?: number): Promise<HolidayDto[]> {
  const { from, to } = yearRange(year);
  const office = await findOfficeForUser(userId);
  return (await repo.listHolidays(from, to, office ? [office.OfficeId] : [])).map(toHolidayDto);
}

/** Only the super admin may change a company-wide holiday; an admin may change their offices' holidays. */
async function assertCanManage(actor: AuthUser, officeId: number | null) {
  if (officeId === null) {
    if (actor.role !== 'SUPER_ADMIN')
      throw AppError.forbidden('Only the super admin can set holidays for every office');
    return;
  }
  if (!inScope(await scopeOf(actor), officeId)) throw outsideScope();
}

async function requireHoliday(actor: AuthUser, id: number) {
  const row = await repo.findHoliday(id);
  if (!row) throw AppError.notFound('Holiday not found');
  await assertCanManage(actor, row.OfficeId);
  return row;
}

export async function createHoliday(actor: AuthUser, input: CreateHolidayInput): Promise<HolidayDto> {
  const officeId = input.officeId ?? null;
  await assertCanManage(actor, officeId);
  let id: number;
  try {
    id = await repo.insertHoliday({ date: input.date, name: input.name, officeId, createdBy: actor.id });
  } catch (err) {
    if (isUniqueViolation(err)) throw duplicate();
    throw err;
  }
  const dto = toHolidayDto((await repo.findHoliday(id))!);
  realtime.holidaysChanged();
  return dto;
}

export async function updateHoliday(
  actor: AuthUser,
  id: number,
  input: UpdateHolidayInput,
): Promise<HolidayDto> {
  const row = await requireHoliday(actor, id);
  try {
    await repo.updateHoliday(id, {
      date: input.date ?? fromDateColumn(row.HolidayDate),
      name: input.name ?? row.Name,
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw duplicate();
    throw err;
  }
  realtime.holidaysChanged();
  return toHolidayDto((await repo.findHoliday(id))!);
}

export async function deleteHoliday(actor: AuthUser, id: number): Promise<void> {
  await requireHoliday(actor, id);
  await repo.deleteHoliday(id);
  realtime.holidaysChanged();
}
