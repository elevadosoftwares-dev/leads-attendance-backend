import { addDaysToWorkDate } from '../../utils/time';
import type { HolidayCalendar } from '../holidays/holiday-calendar';

/** The dates and half-day of a leave. */
export interface LeaveSpan {
  fromDate: string;
  toDate: string;
  halfDay: 'AM' | 'PM' | null;
}

/**
 * The dates of a leave that use up leave: working days for the person's office (Monday to Friday, not a holiday),
 * clipped to [from, to] when given.
 */
export function leaveDates(
  span: LeaveSpan,
  officeId: number | null,
  calendar: HolidayCalendar,
  from?: string,
  to?: string,
): string[] {
  const start = from && from > span.fromDate ? from : span.fromDate;
  const end = to && to < span.toDate ? to : span.toDate;
  const out: string[] = [];
  for (let d = start; d <= end; d = addDaysToWorkDate(d, 1)) {
    if (calendar.isWorkingDay(d, officeId)) out.push(d);
  }
  return out;
}

/** How much leave a date of this leave uses: half a day for a half-day leave, otherwise a whole day. */
export const dayWeight = (span: LeaveSpan) => (span.halfDay ? 0.5 : 1);

/** The leave days a leave uses (half days count 0.5), clipped to [from, to] when given. */
export function leaveDays(
  span: LeaveSpan,
  officeId: number | null,
  calendar: HolidayCalendar,
  from?: string,
  to?: string,
): number {
  return leaveDates(span, officeId, calendar, from, to).length * dayWeight(span);
}

/** The leave days a leave uses in each calendar year it touches. */
export function leaveDaysByYear(
  span: LeaveSpan,
  officeId: number | null,
  calendar: HolidayCalendar,
): Map<number, number> {
  const out = new Map<number, number>();
  for (const d of leaveDates(span, officeId, calendar)) {
    const year = Number(d.slice(0, 4));
    out.set(year, (out.get(year) ?? 0) + dayWeight(span));
  }
  return out;
}
