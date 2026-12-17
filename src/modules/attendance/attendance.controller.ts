import type { Request, Response } from 'express';
import { currentUser } from '../../middleware/auth';
import { parsedQuery } from '../../middleware/validate';
import { ok } from '../../utils/apiResponse';
import * as attendanceService from './attendance.service';
import * as clockOutRequests from './clockOutRequests.service';

export async function getToday(req: Request, res: Response) {
  ok(res, await attendanceService.getToday(currentUser(req).id));
}

export async function clockIn(req: Request, res: Response) {
  ok(res, await attendanceService.clockIn(currentUser(req).id, req.body), 201);
}

export async function stepOut(req: Request, res: Response) {
  ok(res, await attendanceService.stepOut(currentUser(req).id, req.body), 201);
}

export async function backIn(req: Request, res: Response) {
  ok(res, await attendanceService.backIn(currentUser(req).id, req.body));
}

export async function getCurrent(req: Request, res: Response) {
  ok(res, await attendanceService.getCurrentShift(currentUser(req).id));
}

export async function clockOut(req: Request, res: Response) {
  ok(res, await attendanceService.clockOut(currentUser(req).id, req.body));
}

export async function getHistory(req: Request, res: Response) {
  const { month } = parsedQuery<{ month?: string }>(req);
  ok(res, await attendanceService.getHistory(currentUser(req).id, month));
}

export async function requestClockOut(req: Request, res: Response) {
  ok(res, await clockOutRequests.requestClockOut(currentUser(req).id, Number(req.params.id), req.body), 201);
}

export async function listClockOutRequests(req: Request, res: Response) {
  ok(res, await clockOutRequests.listForAdmin(currentUser(req), parsedQuery(req)));
}

export async function reviewClockOutRequest(req: Request, res: Response) {
  ok(res, await clockOutRequests.review(currentUser(req), Number(req.params.id), req.body));
}
