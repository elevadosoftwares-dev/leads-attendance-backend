import { fromDateColumn } from '../../db/pool';
import { isWeekend } from '../../utils/time';
import { listHolidays, type HolidayRow } from './holidays.repository';
import { listWorkingWeekends, type WorkingWeekendRow } from './working-weekends.repository';

/**
 * Which dates are days off, for which offices: Saturdays and Sundays (unless the super admin made one a working
 * day) and holidays. Built once per request from the rows of a date range.
 */
export class HolidayCalendar {
  private readonly byDate = new Map<string, HolidayRow[]>();
  /** Working weekend date → offices it applies to (null: every office). */
  private readonly working = new Map<string, (number | null)[]>();

  constructor(rows: HolidayRow[], workingWeekends: WorkingWeekendRow[] = []) {
    for (const row of rows) {
      const date = fromDateColumn(row.HolidayDate);
      this.byDate.set(date, [...(this.byDate.get(date) ?? []), row]);
    }
    for (const row of workingWeekends) {
      const date = fromDateColumn(row.WorkDate);
      this.working.set(date, [...(this.working.get(date) ?? []), row.OfficeId]);
    }
  }

  /** The holiday's name if `date` is a holiday for `officeId` (the office's own holiday first). */
  nameOn(date: string, officeId: number | null): string | null {
    const rows = this.byDate.get(date);
    if (!rows) return null;
    const own = officeId === null ? undefined : rows.find((r) => r.OfficeId === officeId);
    return (own ?? rows.find((r) => r.OfficeId === null))?.Name ?? null;
  }

  /** Whether a Saturday or Sunday was made a working day for the office (or for every office). */
  isWorkingWeekend(date: string, officeId: number | null): boolean {
    const offices = this.working.get(date);
    if (!offices) return false;
    return offices.includes(null) || (officeId !== null && offices.includes(officeId));
  }

  /** A Saturday or Sunday that is a day off for the office. */
  isWeekendOff(date: string, officeId: number | null): boolean {
    return isWeekend(date) && !this.isWorkingWeekend(date, officeId);
  }

  /**
   * A Saturday or Sunday that is a day off for every one of `officeIds` (null: for every office, i.e. no office
   * works it). Used for whole-day labels in reports.
   */
  isWeekendOffForAll(date: string, officeIds: number[] | null): boolean {
    if (!isWeekend(date)) return false;
    const offices = this.working.get(date);
    if (!offices) return true;
    if (offices.includes(null)) return false;
    return officeIds !== null && !officeIds.some((id) => offices.includes(id));
  }

  /** Not a day-off weekend and not a holiday for the office. */
  isWorkingDay(date: string, officeId: number | null): boolean {
    return !this.isWeekendOff(date, officeId) && this.nameOn(date, officeId) === null;
  }

  /** The holidays on a date that apply to any of `officeIds` (null: any office). */
  holidaysOn(date: string, officeIds: number[] | null = null): { name: string; officeId: number | null }[] {
    return (this.byDate.get(date) ?? [])
      .filter((r) => r.OfficeId === null || officeIds === null || officeIds.includes(r.OfficeId))
      .map((r) => ({ name: r.Name, officeId: r.OfficeId }));
  }

  static readonly EMPTY = new HolidayCalendar([]);
}

/** The calendar (holidays and working weekends of every office) for [from, to]. */
export async function holidayCalendar(from: string, to: string): Promise<HolidayCalendar> {
  const [holidays, working] = await Promise.all([listHolidays(from, to), listWorkingWeekends(from, to)]);
  return new HolidayCalendar(holidays, working);
}
