import { Router, type Request, type Response } from 'express';
import { asyncHandler } from '../../middleware/asyncHandler';
import { currentUser, requireRole } from '../../middleware/auth';
import { parsedQuery, validate } from '../../middleware/validate';
import { ok } from '../../utils/apiResponse';
import {
  calendarQuery,
  myWorkingWeekendsQuery,
  saveWorkingWeekendsBody,
  type CalendarQuery,
} from './calendar.schemas';
import * as service from './calendar.service';

/** Mounted at /admin/calendar: a month's Saturdays, Sundays and holidays. */
export const adminCalendarRouter = Router();

adminCalendarRouter.get(
  '/',
  validate({ query: calendarQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    ok(res, await service.getCalendar(currentUser(req), parsedQuery<CalendarQuery>(req)));
  }),
);
adminCalendarRouter.put(
  '/working-weekends',
  requireRole('SUPER_ADMIN'),
  validate({ body: saveWorkingWeekendsBody }),
  asyncHandler(async (req: Request, res: Response) => {
    ok(res, await service.saveWorkingWeekends(currentUser(req), req.body));
  }),
);

/** Mounted at /me: the working Saturdays and Sundays of the caller's office. */
export const myCalendarRouter = Router();

myCalendarRouter.get(
  '/working-weekends',
  validate({ query: myWorkingWeekendsQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    ok(
      res,
      await service.listMyWorkingWeekends(currentUser(req).id, parsedQuery<{ year?: number }>(req).year),
    );
  }),
);
