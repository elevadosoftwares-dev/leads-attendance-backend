import { listLiveRows } from '../modules/admin/admin.repository';
import { pushService } from '../services/push.service';
import { logger } from '../utils/logger';
import { todayWorkDate } from '../utils/time';

/**
 * Daily 08:45: remind employees who haven't clocked in to do so. Not on a Saturday or Sunday off for their office
 * (one the super admin made a working day is reminded), not on their office's holidays, nor when on
 * leave for the morning (whole day or AM half day); an afternoon half day still works the morning.
 */
export async function runShiftReminder(): Promise<number[]> {
  const rows = await listLiveRows(todayWorkDate());
  const offMorning = (r: (typeof rows)[number]) => r.OnLeave && r.LeaveHalfDay !== 'PM';
  const userIds = rows
    .filter((r) => r.ClockInUtc === null && !r.WeekendOff && !r.HolidayName && !offMorning(r))
    .map((r) => r.UserId);
  if (userIds.length > 0) {
    // A reminder is only useful in the moment, so it is not kept in the inbox.
    await pushService.notifyUsers(
      userIds,
      {
        title: 'Your shift starts soon',
        body: 'Remember to clock in when you arrive at the office.',
        data: { type: 'SHIFT_REMINDER' },
      },
      { inbox: false },
    );
  }
  logger.info({ count: userIds.length }, 'Shift reminder job finished');
  return userIds;
}
