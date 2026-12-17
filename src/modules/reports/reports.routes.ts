import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../middleware/asyncHandler';
import { currentUser } from '../../middleware/auth';
import { parsedQuery, validate, workDateString } from '../../middleware/validate';
import { AppError } from '../../utils/AppError';
import { ok } from '../../utils/apiResponse';
import { currentMonth, monthRange, todayWorkDate } from '../../utils/time';
import * as daily from './daily.service';
import * as service from './reports.service';
import * as suspicious from './suspicious.service';

/** The longest range one report may cover. */
export const MAX_REPORT_DAYS = 366;

const DAY_MS = 86_400_000;

/** UTF-8 byte-order mark, so Excel reads non-ASCII names correctly. */
export const BOM = String.fromCharCode(0xfeff);

/** How a report is laid out: totals per person, every date one by one, or (attendance) a people-by-dates grid. */
export const REPORT_VIEWS = ['summary', 'daily', 'register'] as const;
export type ReportView = (typeof REPORT_VIEWS)[number];

/**
 * `from`/`to` default to the current month so far. `format=csv` downloads a spreadsheet instead of JSON.
 * `view` defaults to `summary`; `register` is offered by the attendance report only.
 */
export const reportQuery = z
  .object({
    from: workDateString.optional(),
    to: workDateString.optional(),
    officeId: z.coerce.number().int().positive().optional(),
    format: z.enum(['json', 'csv']).default('json'),
    view: z.enum(REPORT_VIEWS).default('summary'),
  })
  .transform((v) => {
    const today = todayWorkDate();
    const from = v.from ?? (v.to ? v.to.slice(0, 8) + '01' : monthRange(currentMonth()).from);
    const to = v.to ?? (from <= today ? today : from);
    return { ...v, from, to };
  })
  .refine((v) => v.from <= v.to, { message: 'must be on or after from', path: ['to'] })
  .refine((v) => (Date.parse(v.to) - Date.parse(v.from)) / DAY_MS < MAX_REPORT_DAYS, {
    message: `A report covers at most ${MAX_REPORT_DAYS} days`,
    path: ['to'],
  });

type ReportQuery = z.infer<typeof reportQuery>;

function sendCsv(res: Response, name: string, query: ReportQuery, csv: string) {
  const suffix = query.view === 'summary' ? '' : `-${query.view}`;
  res
    .status(200)
    .type('text/csv; charset=utf-8')
    .attachment(`${name}${suffix}-${query.from}-to-${query.to}.csv`)
    // A byte-order mark so Excel opens UTF-8 names correctly.
    .send(BOM + csv);
}

type Actor = ReturnType<typeof currentUser>;

/** Builds a report and writes it as CSV. */
interface ReportBuilder<T> {
  build: (actor: Actor, q: service.ReportRange) => Promise<T>;
  csv: (report: T) => string;
}

const builder = <T>(build: ReportBuilder<T>['build'], csv: ReportBuilder<T>['csv']): ReportBuilder<unknown> =>
  ({ build, csv }) as ReportBuilder<unknown>;

function reportHandler(name: string, views: Partial<Record<ReportView, ReportBuilder<unknown>>>) {
  return asyncHandler(async (req: Request, res: Response) => {
    const query = parsedQuery<ReportQuery>(req);
    const view = views[query.view];
    if (!view) {
      const message = `The ${name} report has no ${query.view} view`;
      throw AppError.validation(message, { fields: [{ field: 'view', message }] });
    }
    const report = await view.build(currentUser(req), query);
    if (query.format === 'csv') sendCsv(res, name, query, view.csv(report));
    else ok(res, report);
  });
}

/** Mounted at /admin/reports (behind the admin guard). `GET /admin/reports` itself lists daily reports. */
export const adminReportsRouter = Router();

adminReportsRouter.get(
  '/attendance',
  validate({ query: reportQuery }),
  reportHandler('attendance', {
    summary: builder(service.attendanceReport, service.attendanceCsv),
    daily: builder(daily.dailyAttendanceReport, daily.dailyAttendanceCsv),
    register: builder(daily.attendanceRegister, daily.registerCsv),
  }),
);
adminReportsRouter.get(
  '/tasks',
  validate({ query: reportQuery }),
  reportHandler('tasks', {
    summary: builder(service.taskReport, service.taskCsv),
    daily: builder(daily.dailyTaskReport, daily.dailyTaskCsv),
  }),
);
// Clock-ins that may have been made for someone else, judged by the phone used (summary view only).
adminReportsRouter.get(
  '/suspicious-clock-ins',
  validate({ query: reportQuery }),
  reportHandler('suspicious-clock-ins', {
    summary: builder(suspicious.suspiciousReport, suspicious.suspiciousCsv),
  }),
);
adminReportsRouter.get(
  '/leaves',
  validate({ query: reportQuery }),
  reportHandler('leave', {
    summary: builder(service.leaveReport, service.leaveCsv),
    daily: builder(daily.dailyLeaveReport, daily.dailyLeaveCsv),
  }),
);
