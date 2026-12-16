import type { Request, Response } from 'express';
import { currentUser } from '../../middleware/auth';
import { parsedParams, parsedQuery } from '../../middleware/validate';
import { ok } from '../../utils/apiResponse';
import * as teamsService from './teams.service';

type IdParams = { id: number };

export async function list(req: Request, res: Response) {
  ok(res, await teamsService.listTeams(currentUser(req), parsedQuery<{ officeId?: number }>(req).officeId));
}

export async function get(req: Request, res: Response) {
  ok(res, await teamsService.getTeam(currentUser(req), parsedParams<IdParams>(req).id));
}

export async function create(req: Request, res: Response) {
  ok(res, await teamsService.createTeam(currentUser(req), req.body), 201);
}

export async function update(req: Request, res: Response) {
  ok(res, await teamsService.updateTeam(currentUser(req), parsedParams<IdParams>(req).id, req.body));
}

export async function remove(req: Request, res: Response) {
  await teamsService.deleteTeam(currentUser(req), parsedParams<IdParams>(req).id);
  ok(res, { deleted: true });
}
