import type { Request, Response } from 'express';
import { currentUser } from '../../middleware/auth';
import { parsedParams, parsedQuery } from '../../middleware/validate';
import { ok } from '../../utils/apiResponse';
import * as officesService from './offices.service';

type IdParams = { id: number };

export async function list(req: Request, res: Response) {
  const { includeInactive } = parsedQuery<{ includeInactive?: boolean }>(req);
  ok(res, await officesService.listOffices(currentUser(req), { includeInactive }));
}

export async function get(req: Request, res: Response) {
  ok(res, await officesService.getOffice(currentUser(req), parsedParams<IdParams>(req).id));
}

export async function create(req: Request, res: Response) {
  ok(res, await officesService.createOffice(req.body), 201);
}

export async function update(req: Request, res: Response) {
  ok(res, await officesService.updateOffice(parsedParams<IdParams>(req).id, req.body));
}

export async function deactivate(req: Request, res: Response) {
  ok(res, await officesService.deactivateOffice(parsedParams<IdParams>(req).id));
}

export async function reactivate(req: Request, res: Response) {
  ok(res, await officesService.reactivateOffice(parsedParams<IdParams>(req).id));
}

export async function getOwn(req: Request, res: Response) {
  ok(res, await officesService.getOwnOffice(currentUser(req)));
}

export async function updateOwn(req: Request, res: Response) {
  ok(res, await officesService.updateOwnOffice(currentUser(req), req.body));
}

export async function names(_req: Request, res: Response) {
  ok(res, await officesService.listOfficeNames());
}

export async function getCompany(_req: Request, res: Response) {
  ok(res, officesService.getCompanySettings());
}

export async function updateCompany(req: Request, res: Response) {
  ok(res, await officesService.updateCompanySettings(req.body));
}
