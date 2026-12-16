import { Router, type Request, type Response } from 'express';
import { asyncHandler } from '../../middleware/asyncHandler';
import { currentUser } from '../../middleware/auth';
import { idParam, parsedParams, parsedQuery, validate } from '../../middleware/validate';
import { ok } from '../../utils/apiResponse';
import {
  createHolidayBody,
  listHolidaysQuery,
  updateHolidayBody,
  type ListHolidaysQuery,
} from './holidays.schemas';
import * as service from './holidays.service';

const id = (req: Request) => parsedParams<{ id: number }>(req).id;

/** Mounted at /admin/holidays (behind the admin guard). */
export const adminHolidaysRouter = Router();

adminHolidaysRouter.get(
  '/',
  validate({ query: listHolidaysQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    ok(res, await service.listHolidays(currentUser(req), parsedQuery<ListHolidaysQuery>(req)));
  }),
);
adminHolidaysRouter.post(
  '/',
  validate({ body: createHolidayBody }),
  asyncHandler(async (req: Request, res: Response) => {
    ok(res, await service.createHoliday(currentUser(req), req.body), 201);
  }),
);
adminHolidaysRouter.patch(
  '/:id',
  validate({ params: idParam, body: updateHolidayBody }),
  asyncHandler(async (req: Request, res: Response) => {
    ok(res, await service.updateHoliday(currentUser(req), id(req), req.body));
  }),
);
adminHolidaysRouter.delete(
  '/:id',
  validate({ params: idParam }),
  asyncHandler(async (req: Request, res: Response) => {
    await service.deleteHoliday(currentUser(req), id(req));
    ok(res, { deleted: true });
  }),
);

/** Mounted at /me/holidays: the holidays that apply to the caller's office. */
export const myHolidaysRouter = Router();

myHolidaysRouter.get(
  '/',
  validate({ query: listHolidaysQuery.pick({ year: true }) }),
  asyncHandler(async (req: Request, res: Response) => {
    ok(res, await service.listMyHolidays(currentUser(req).id, parsedQuery<{ year?: number }>(req).year));
  }),
);
