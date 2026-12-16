import type { Request, Response } from 'express';
import { currentUser } from '../../middleware/auth';
import { parsedParams, parsedQuery } from '../../middleware/validate';
import { ok } from '../../utils/apiResponse';
import * as adminService from './admin.service';

type OfficeQuery = { officeId?: number };
type DateQuery = OfficeQuery & { date?: string };

export async function overview(req: Request, res: Response) {
  ok(res, await adminService.getOverview(currentUser(req), parsedQuery<OfficeQuery>(req).officeId));
}

export async function liveAttendance(req: Request, res: Response) {
  const { date, officeId } = parsedQuery<DateQuery>(req);
  ok(res, await adminService.getLiveAttendance(currentUser(req), { date, officeId }));
}

export async function userHistory(req: Request, res: Response) {
  const { month } = parsedQuery<{ month?: string }>(req);
  ok(res, await adminService.getUserHistory(currentUser(req), parsedParams<{ id: number }>(req).id, month));
}

export async function manualAttendance(req: Request, res: Response) {
  ok(res, await adminService.addManualAttendance(currentUser(req), req.body), 201);
}

export async function reports(req: Request, res: Response) {
  const { date, officeId } = parsedQuery<DateQuery>(req);
  ok(res, await adminService.listReports(currentUser(req), { date, officeId }));
}

const recordId = (req: Request) => parsedParams<{ id: number }>(req).id;

export async function getAttendance(req: Request, res: Response) {
  ok(res, await adminService.getAttendanceRecord(currentUser(req), recordId(req)));
}

export async function correctAttendance(req: Request, res: Response) {
  ok(res, await adminService.correctAttendance(currentUser(req), recordId(req), req.body));
}

export async function deleteAttendance(req: Request, res: Response) {
  ok(res, await adminService.deleteAttendanceRecord(currentUser(req), recordId(req), req.body?.reason));
}
