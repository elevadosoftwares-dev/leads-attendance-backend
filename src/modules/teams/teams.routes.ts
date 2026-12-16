import { Router } from 'express';
import { asyncHandler } from '../../middleware/asyncHandler';
import { idParam, validate } from '../../middleware/validate';
import * as controller from './teams.controller';
import { createTeamBody, listTeamsQuery, updateTeamBody } from './teams.schemas';

/** Mounted at /admin/teams (behind the admin router's ADMIN check). */
export const adminTeamsRouter = Router();

adminTeamsRouter.get('/', validate({ query: listTeamsQuery }), asyncHandler(controller.list));
adminTeamsRouter.post('/', validate({ body: createTeamBody }), asyncHandler(controller.create));
adminTeamsRouter.get('/:id', validate({ params: idParam }), asyncHandler(controller.get));
adminTeamsRouter.patch(
  '/:id',
  validate({ params: idParam, body: updateTeamBody }),
  asyncHandler(controller.update),
);
adminTeamsRouter.delete('/:id', validate({ params: idParam }), asyncHandler(controller.remove));
