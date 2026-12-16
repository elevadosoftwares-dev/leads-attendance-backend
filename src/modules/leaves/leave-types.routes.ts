import { Router, type Request, type Response } from 'express';
import { asyncHandler } from '../../middleware/asyncHandler';
import { currentUser, requireRole } from '../../middleware/auth';
import { idParam, parsedParams, parsedQuery, validate } from '../../middleware/validate';
import { ok } from '../../utils/apiResponse';
import {
  balanceQuery,
  createLeaveTypeBody,
  listLeaveTypesQuery,
  updateLeaveTypeBody,
} from './leave-types.schemas';
import * as service from './leave-types.service';

const superAdmin = requireRole('SUPER_ADMIN');
const year = (req: Request) => parsedQuery<{ year?: number }>(req).year;

/** Mounted at /admin/leave-types. Admins read the list; the super admin adds and changes types. */
export const adminLeaveTypesRouter = Router();

adminLeaveTypesRouter.get(
  '/',
  validate({ query: listLeaveTypesQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    ok(res, await service.listLeaveTypes(parsedQuery<{ includeInactive: boolean }>(req).includeInactive));
  }),
);
adminLeaveTypesRouter.post(
  '/',
  superAdmin,
  validate({ body: createLeaveTypeBody }),
  asyncHandler(async (req: Request, res: Response) => {
    ok(res, await service.createLeaveType(req.body), 201);
  }),
);
adminLeaveTypesRouter.patch(
  '/:id',
  superAdmin,
  validate({ params: idParam, body: updateLeaveTypeBody }),
  asyncHandler(async (req: Request, res: Response) => {
    ok(res, await service.updateLeaveType(parsedParams<{ id: number }>(req).id, req.body));
  }),
);

/** `GET /admin/users/:id/leave-balance`. */
export const userLeaveBalanceHandler = [
  validate({ params: idParam, query: balanceQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    ok(
      res,
      await service.leaveBalancesFor(currentUser(req), parsedParams<{ id: number }>(req).id, year(req)),
    );
  }),
];

/** Mounted at /me: the leave types in use and the caller's balances. */
export const myLeaveTypesRouter = Router();

myLeaveTypesRouter.get(
  '/leave-types',
  asyncHandler(async (_req: Request, res: Response) => {
    ok(res, await service.listLeaveTypes());
  }),
);
myLeaveTypesRouter.get(
  '/leave-balance',
  requireRole('EMPLOYEE'),
  validate({ query: balanceQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    ok(res, await service.leaveBalances(currentUser(req).id, year(req)));
  }),
);
