import cron, { type ScheduledTask } from 'node-cron';
import { logger } from '../utils/logger';
import { companyTimezone, onCompanyTimezoneChange } from '../utils/time';
import { runAutoClockOut } from './autoClockOut.job';
import { runPurgeNotifications } from './purgeNotifications.job';
import { runShiftReminder } from './shiftReminder.job';

/**
 * Schedules background jobs in the company timezone, rescheduling them when the super admin changes it. Returns a
 * function that stops them.
 */
export function startJobs(): () => void {
  const guard = (name: string, job: () => Promise<unknown>) => async () => {
    try {
      await job();
    } catch (err) {
      logger.error({ err }, `Job failed: ${name}`);
    }
  };

  const schedule = (timezone: string): ScheduledTask[] => {
    const options = { timezone, noOverlap: true };
    const tasks = [
      // Every day: the job skips Saturdays and Sundays that are days off for each employee's office.
      cron.schedule('45 8 * * *', guard('shift-reminder', runShiftReminder), {
        ...options,
        name: 'shift-reminder',
      }),
      cron.schedule(
        '59 23 * * *',
        guard('auto-clock-out', () => runAutoClockOut()),
        {
          ...options,
          name: 'auto-clock-out',
        },
      ),
      cron.schedule(
        '30 3 * * *',
        guard('purge-notifications', () => runPurgeNotifications()),
        {
          ...options,
          name: 'purge-notifications',
        },
      ),
    ];
    logger.info(
      { timezone },
      'Scheduled jobs: shift reminder (08:45 working days), auto clock-out (23:59 daily), notification purge (03:30 daily)',
    );
    return tasks;
  };

  const stop = (tasks: ScheduledTask[]) => {
    for (const task of tasks) void task.stop();
  };

  let tasks = schedule(companyTimezone());
  const unsubscribe = onCompanyTimezoneChange((timezone) => {
    stop(tasks);
    tasks = schedule(timezone);
  });

  return () => {
    unsubscribe();
    stop(tasks);
  };
}
