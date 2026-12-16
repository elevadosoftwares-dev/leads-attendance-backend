import { fromDateColumn, withTransaction } from '../../db/pool';
import { realtime } from '../../services/realtime.service';
import { AppError } from '../../utils/AppError';
import { addDaysToWorkDate, dayOfWeek, isWeekend, monthRange, todayWorkDate } from '../../utils/time';
import type { AuthUser } from '../auth/auth.types';
import { inScope, officeFilter, outsideScope, scopeOf } from '../offices/office-scope';
import { findOfficeForUser } from '../offices/offices.repository';
import * as holidaysRepo from './holidays.repository';
import { toHolidayDto, type HolidayDto } from './holidays.service';
import type { CalendarQuery, SaveWorkingWeekendsInput } from './calendar.schemas';
import * as repo from './working-weekends.repository';

/*
 * The work calendar of a month: its Saturdays and Sundays (days off unless the super admin ticks them as working
 * days, for every office or for one office) and its holidays.
 */

export interface CalendarWeekend {
  date: string;
  day: 'SAT' | 'SUN';
  /** A working day for the scope shown (set for it, or for every office). */
  working: boolean;
  /** Made a working day for every office (when an office's calendar is shown, it can only be changed there). */
  allOffices: boolean;
}

export interface WorkCalendar {
  month: string;
  /** Null: the company-wide calendar. */
  officeId: number | null;
  weekends: CalendarWeekend[];
  /** Holidays in the month for the scope (company-wide ones and the office's own). */
  holidays: HolidayDto[];
  /** Days that are worked in the month for the scope: weekdays and working weekends, less holidays. */
  workingDays: number;
  /** Only the super admin changes working weekends. */
  canEdit: boolean;
}

const currentMonth = () => todayWorkDate().slice(0, 7);

function datesOf(month: string): string[] {
  const { from, to } = monthRange(month);
  const out: string[] = [];
  for (let d = from; d <= to; d = addDaysToWorkDate(d, 1)) out.push(d);
  return out;
}

async function buildCalendar(actor: AuthUser, month: string, officeId: number | null): Promise<WorkCalendar> {
  const { from, to } = monthRange(month);
  // An office's calendar: the company-wide rows and the office's own; the company-wide calendar: those rows only
  // (holidays: everything the admin can see, labelled with their office).
  const [working, holidays] = await Promise.all([
    repo.listWorkingWeekends(from, to, officeId === null ? [] : [officeId]),
    holidaysRepo.listHolidays(
      from,
      to,
      officeId === null ? officeFilter(await scopeOf(actor), undefined) : [officeId],
    ),
  ]);
  const allOffices = new Set(
    working.filter((w) => w.OfficeId === null).map((w) => fromDateColumn(w.WorkDate)),
  );
  const any = new Set(working.map((w) => fromDateColumn(w.WorkDate)));
  const days = datesOf(month);
  const holidayOn = (d: string) =>
    holidays.some(
      (h) => fromDateColumn(h.HolidayDate) === d && (h.OfficeId === null || h.OfficeId === officeId),
    );
  const workingDays = days.filter((d) => (!isWeekend(d) || any.has(d)) && !holidayOn(d)).length;
  return {
    month,
    officeId,
    weekends: days
      .filter((d) => isWeekend(d))
      .map((date) => ({
        date,
        day: dayOfWeek(date) === 6 ? 'SAT' : 'SUN',
        working: any.has(date),
        allOffices: allOffices.has(date),
      })),
    holidays: holidays.map(toHolidayDto),
    workingDays,
    canEdit: actor.role === 'SUPER_ADMIN',
  };
}

async function assertCanView(actor: AuthUser, officeId: number | null) {
  if (officeId !== null && !inScope(await scopeOf(actor), officeId)) throw outsideScope();
}

/** `GET /admin/calendar`: a month's weekends and holidays, company-wide or for one office. */
export async function getCalendar(actor: AuthUser, query: CalendarQuery): Promise<WorkCalendar> {
  const officeId = query.officeId ?? null;
  await assertCanView(actor, officeId);
  return buildCalendar(actor, query.month ?? currentMonth(), officeId);
}

/** `PUT /admin/calendar/working-weekends`: the super admin ticks the Saturdays and Sundays that are worked. */
export async function saveWorkingWeekends(
  actor: AuthUser,
  input: SaveWorkingWeekendsInput,
): Promise<WorkCalendar> {
  if (actor.role !== 'SUPER_ADMIN') {
    throw AppError.forbidden('Only the super admin can change working Saturdays and Sundays');
  }
  const { from, to } = monthRange(input.month);
  const wrong = input.workingDates.filter((d) => d < from || d > to || !isWeekend(d));
  if (wrong.length > 0) {
    throw AppError.validation(`Only Saturdays and Sundays of ${input.month} can be working days`, {
      fields: [
        { field: 'workingDates', message: `not a Saturday or Sunday of the month: ${wrong.join(', ')}` },
      ],
    });
  }
  let dates = [...new Set(input.workingDates)];
  if (input.officeId !== null) {
    // Dates already worked by every office need no office row.
    const companyWide = await repo.listWorkingWeekends(from, to, []);
    const shared = new Set(companyWide.map((w) => fromDateColumn(w.WorkDate)));
    dates = dates.filter((d) => !shared.has(d));
  }
  await withTransaction((tx) =>
    repo.replaceWorkingWeekends({ from, to, officeId: input.officeId, dates, createdBy: actor.id }, tx),
  );
  realtime.holidaysChanged();
  return buildCalendar(actor, input.month, input.officeId);
}

/** `GET /me/working-weekends?year=`: the Saturdays and Sundays the employee's office works in the year. */
export async function listMyWorkingWeekends(userId: number, year?: number): Promise<string[]> {
  const y = year ?? Number(todayWorkDate().slice(0, 4));
  const office = await findOfficeForUser(userId);
  const rows = await repo.listWorkingWeekends(`${y}-01-01`, `${y}-12-31`, office ? [office.OfficeId] : []);
  return [...new Set(rows.map((r) => fromDateColumn(r.WorkDate)))];
}
