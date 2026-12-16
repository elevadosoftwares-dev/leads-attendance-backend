import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../middleware/asyncHandler';
import { currentUser } from '../../middleware/auth';
import { idParam, paginationQuery, parsedParams, parsedQuery, validate } from '../../middleware/validate';
import { ok } from '../../utils/apiResponse';
import * as service from './notifications.service';

export const listNotificationsQuery = z.object({
  unreadOnly: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v === 'true'),
  ...paginationQuery,
});

/** Without `ids`, every notification is marked read. */
export const markReadBody = z.object({
  ids: z.array(z.number().int().positive()).max(500).optional(),
});

/** Mounted at /me/notifications (behind `authenticate`): any signed-in user's inbox. */
export const myNotificationsRouter = Router();

myNotificationsRouter.get(
  '/',
  validate({ query: listNotificationsQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    const query = parsedQuery<z.infer<typeof listNotificationsQuery>>(req);
    ok(res, await service.list(currentUser(req).id, query));
  }),
);

myNotificationsRouter.get(
  '/unread-count',
  asyncHandler(async (req: Request, res: Response) => {
    ok(res, await service.unreadCount(currentUser(req).id));
  }),
);

myNotificationsRouter.post(
  '/read',
  validate({ body: markReadBody }),
  asyncHandler(async (req: Request, res: Response) => {
    ok(res, await service.markRead(currentUser(req).id, req.body.ids));
  }),
);

myNotificationsRouter.delete(
  '/:id',
  validate({ params: idParam }),
  asyncHandler(async (req: Request, res: Response) => {
    ok(res, await service.remove(currentUser(req).id, parsedParams<{ id: number }>(req).id));
  }),
);
