import { Router } from 'express';
import { asyncHandler } from '../../middleware/asyncHandler';
import { authenticate, requireRole } from '../../middleware/auth';
import { idParam, validate } from '../../middleware/validate';
import { adminAnnouncementsRouter } from '../announcements/announcements.routes';
import { adminClockOutRequestsRouter } from '../attendance/attendance.routes';
import { adminCalendarRouter } from '../holidays/calendar.routes';
import { adminHolidaysRouter } from '../holidays/holidays.routes';
import { adminLeaveTypesRouter, userLeaveBalanceHandler } from '../leaves/leave-types.routes';
import { adminLeavesRouter } from '../leaves/leaves.routes';
import { adminCompanyRouter, adminOfficeRouter, adminOfficesRouter } from '../offices/offices.routes';
import { adminReportsRouter } from '../reports/reports.routes';
import { adminTeamsRouter } from '../teams/teams.routes';
import { adminTasksRouter } from '../tasks/tasks.routes';
import { adminUsersRouter } from '../users/users.routes';
import * as controller from './admin.controller';
import {
  correctAttendanceBody,
  dateQuery,
  deleteAttendanceBody,
  liveQuery,
  manualAttendanceBody,
  monthQuery,
  officeQuery,
} from './admin.schemas';

/** Everything under /admin requires an ADMIN access token. */
export const adminRouter = Router();

adminRouter.use(authenticate, requireRole('ADMIN'));
adminRouter.use('/tasks', adminTasksRouter);
adminRouter.use('/announcements', adminAnnouncementsRouter);
adminRouter.use('/users', adminUsersRouter);
adminRouter.use('/office', adminOfficeRouter);
adminRouter.use('/offices', adminOfficesRouter);
adminRouter.use('/company', adminCompanyRouter);
adminRouter.use('/teams', adminTeamsRouter);
adminRouter.use('/leaves', adminLeavesRouter);
adminRouter.use('/leave-types', adminLeaveTypesRouter);
adminRouter.use('/holidays', adminHolidaysRouter);
adminRouter.use('/calendar', adminCalendarRouter);
adminRouter.use('/reports', adminReportsRouter);
adminRouter.use('/clock-out-requests', adminClockOutRequestsRouter);

adminRouter.get('/overview', validate({ query: officeQuery }), asyncHandler(controller.overview));
adminRouter.get('/attendance/live', validate({ query: liveQuery }), asyncHandler(controller.liveAttendance));
adminRouter.get(
  '/users/:id/attendance',
  validate({ params: idParam, query: monthQuery }),
  asyncHandler(controller.userHistory),
);
adminRouter.get('/users/:id/leave-balance', ...userLeaveBalanceHandler);
adminRouter.post(
  '/attendance/manual',
  validate({ body: manualAttendanceBody }),
  asyncHandler(controller.manualAttendance),
);
// After /attendance/live and /attendance/manual, so those are not taken for ids.
adminRouter.get('/attendance/:id', validate({ params: idParam }), asyncHandler(controller.getAttendance));
adminRouter.patch(
  '/attendance/:id',
  validate({ params: idParam, body: correctAttendanceBody }),
  asyncHandler(controller.correctAttendance),
);
adminRouter.delete(
  '/attendance/:id',
  validate({ params: idParam, body: deleteAttendanceBody }),
  asyncHandler(controller.deleteAttendance),
);
adminRouter.get('/reports', validate({ query: dateQuery }), asyncHandler(controller.reports));
