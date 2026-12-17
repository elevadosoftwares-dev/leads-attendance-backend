import { withTransaction } from '../db/pool';
import { holidayCalendar } from '../modules/holidays/holiday-calendar';
import { toTaskSummaryWithAssignee } from '../modules/tasks/tasks.mapper';
import * as tasksRepo from '../modules/tasks/tasks.repository';
import { pushService } from '../services/push.service';
import { realtime } from '../services/realtime.service';
import { logger } from '../utils/logger';
import { addDaysToWorkDate, combineWorkDateAndTime, toLocalTime, toWorkDate } from '../utils/time';

/**
 * Daily, just after midnight (and once at start-up): every unfinished part of a task (TODO, IN_PROGRESS,
 * CARRIED_OVER) due before today moves to the person's next working day (today, unless their office is off),
 * at the same time of day. Work already started stays IN_PROGRESS; the rest becomes CARRIED_OVER. Each person is
 * told how many tasks moved. Parts marked done (waiting for approval or approved) never move.
 *
 * Returns how many parts were moved.
 */
export async function runRollOverTasks(asOf: Date = new Date()): Promise<number> {
  const today = toWorkDate(asOf);
  const overdue = await tasksRepo.listOverdueAssignments(today);
  if (overdue.length === 0) return 0;

  const calendar = await holidayCalendar(today, addDaysToWorkDate(today, 21));
  const nextWorkingDay = (officeId: number): string => {
    for (let d = today, i = 0; i <= 21; d = addDaysToWorkDate(d, 1), i++) {
      if (calendar.isWorkingDay(d, officeId)) return d;
    }
    return today;
  };

  const movedTasks = new Set<number>();
  const perUser = new Map<number, { count: number; date: string }>();
  for (const part of overdue) {
    const date = nextWorkingDay(part.OfficeId);
    const dueUtc = combineWorkDateAndTime(date, toLocalTime(part.DueUtc));
    try {
      const moved = await withTransaction((tx) =>
        tasksRepo.rollOverAssignment(part.TaskId, part.UserId, dueUtc, date, tx),
      );
      if (!moved) continue;
      movedTasks.add(part.TaskId);
      const entry = perUser.get(part.UserId) ?? { count: 0, date };
      entry.count += 1;
      perUser.set(part.UserId, entry);
    } catch (err) {
      logger.error({ err, taskId: part.TaskId, userId: part.UserId }, 'Task roll-over failed');
    }
  }

  for (const [userId, { count, date }] of perUser) {
    void pushService.notifyUsers([userId], {
      title: count === 1 ? 'Unfinished task moved on' : `${count} unfinished tasks moved on`,
      body:
        date === today
          ? `${count === 1 ? 'It is' : 'They are'} now due today.`
          : `${count === 1 ? 'It is' : 'They are'} now due on your next working day (${date}).`,
      data: { type: 'TASKS_CARRIED_OVER', date },
    });
  }

  if (movedTasks.size > 0) {
    const ids = [...movedTasks];
    const [rows, assignees] = await Promise.all([
      Promise.all(ids.map((id) => tasksRepo.findTaskById(id))),
      tasksRepo.listAssignees(ids),
    ]);
    realtime.tasksChanged(
      rows.filter((r) => r !== null).map((r) => toTaskSummaryWithAssignee(r, assignees.get(r.TaskId) ?? [])),
    );
  }
  const total = [...perUser.values()].reduce((sum, e) => sum + e.count, 0);
  logger.info({ moved: total, people: perUser.size }, 'Task roll-over finished');
  return total;
}
