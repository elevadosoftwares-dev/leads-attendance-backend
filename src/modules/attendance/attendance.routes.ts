import { Router } from 'express';
import { asyncHandler } from '../../middleware/asyncHandler';
import { authenticate, requireRole } from '../../middleware/auth';
import { idParam, validate } from '../../middleware/validate';
import * as controller from './attendance.controller';
import {
  backInBody,
  clockInBody,
  clockOutBody,
  clockOutRequestBody,
  clockOutRequestsQuery,
  clockOutReviewBody,
  historyQuery,
  stepOutBody,
} from './attendance.schemas';

export const attendanceRouter = Router();

attendanceRouter.use(authenticate, requireRole('EMPLOYEE'));
attendanceRouter.post('/clock-in', validate({ body: clockInBody }), asyncHandler(controller.clockIn));
attendanceRouter.post('/step-out', validate({ body: stepOutBody }), asyncHandler(controller.stepOut));
attendanceRouter.post('/back-in', validate({ body: backInBody }), asyncHandler(controller.backIn));
attendanceRouter.get('/current', asyncHandler(controller.getCurrent));
attendanceRouter.post('/clock-out', validate({ body: clockOutBody }), asyncHandler(controller.clockOut));
attendanceRouter.post(
  '/:id/clock-out-request',
  validate({ params: idParam, body: clockOutRequestBody }),
  asyncHandler(controller.requestClockOut),
);
attendanceRouter.get('/history', validate({ query: historyQuery }), asyncHandler(controller.getHistory));

/** `/admin/clock-out-requests`: corrections asked for after a missed clock-out (mounted by the admin router). */
export const adminClockOutRequestsRouter = Router();
adminClockOutRequestsRouter.get(
  '/',
  validate({ query: clockOutRequestsQuery }),
  asyncHandler(controller.listClockOutRequests),
);
adminClockOutRequestsRouter.post(
  '/:id/review',
  validate({ params: idParam, body: clockOutReviewBody }),
  asyncHandler(controller.reviewClockOutRequest),
);
