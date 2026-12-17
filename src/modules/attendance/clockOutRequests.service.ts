import { fromDateColumn, isUniqueViolation, withTransaction } from '../../db/pool';
import { pushService } from '../../services/push.service';
import { realtime } from '../../services/realtime.service';
import { AppError } from '../../utils/AppError';
import { addDaysToWorkDate, isoUtc, toLocalTime, todayWorkDate } from '../../utils/time';
import type { AuthUser } from '../auth/auth.types';
import { adminIdsForOffice, assertUserInScope, officeFilter, scopeOf } from '../offices/office-scope';
import { shiftTimezone, toAttendanceDto, type AttendanceDto } from './attendance.mapper';
import * as attendanceRepo from './attendance.repository';
import * as breaksRepo from './breaks.repository';
import * as repo from './clockOutRequests.repository';

/** How many days back a missed clock-out can still be corrected by request (and is shown to the person). */
export const CLOCK_OUT_REQUEST_DAYS = 7;

export interface ClockOutRequestDto {
  id: number;
  attendanceId: number;
  user: { id: number; name: string };
  workDate: string;
  clockInUtc: string;
  /** The clock-out the shift had when the request was made (the automatic one). */
  recordedClockOutUtc: string;
  requestedClockOutUtc: string;
  reason: string;
  status: repo.ClockOutRequestStatus;
  reviewedBy: { id: number; name: string } | null;
  reviewedUtc: string | null;
  reviewNote: string | null;
  createdUtc: string;
  /** IANA timezone of the shift's local times. */
  timezone: string;
}

export function toClockOutRequestDto(row: repo.ClockOutRequestRow): ClockOutRequestDto {
  return {
    id: row.RequestId,
    attendanceId: row.AttendanceId,
    user: { id: row.UserId, name: row.UserName },
    workDate: fromDateColumn(row.WorkDate),
    clockInUtc: isoUtc(row.ClockInUtc),
    recordedClockOutUtc: isoUtc(row.RecordedClockOutUtc),
    requestedClockOutUtc: isoUtc(row.RequestedClockOutUtc),
    reason: row.Reason,
    status: row.Status,
    reviewedBy:
      row.ReviewedBy !== null && row.ReviewedByName !== null
        ? { id: row.ReviewedBy, name: row.ReviewedByName }
        : null,
    reviewedUtc: isoUtc(row.ReviewedUtc),
    reviewNote: row.ReviewNote,
    createdUtc: isoUtc(row.CreatedUtc),
    timezone: shiftTimezone(row),
  };
}

export interface MissedClockOutView {
  attendance: AttendanceDto;
  /** The latest request for it, if one was made. */
  request: ClockOutRequestDto | null;
}

function earliestCorrectableDate(): string {
  return addDaysToWorkDate(todayWorkDate(), -CLOCK_OUT_REQUEST_DAYS);
}

/** The person's latest missed clock-out of the last week, for the warning on the home screen. */
export async function latestMissedClockOut(userId: number): Promise<MissedClockOutView | null> {
  const id = await repo.latestMissedShiftId(userId, new Date(`${earliestCorrectableDate()}T00:00:00Z`));
  if (id === null) return null;
  const [record, requests] = await Promise.all([
    attendanceRepo.findAttendanceById(id),
    repo.latestForAttendance([id]),
  ]);
  if (!record) return null;
  const request = requests.get(id);
  return { attendance: toAttendanceDto(record), request: request ? toClockOutRequestDto(request) : null };
}

/** Latest request per shift, for history lists. */
export async function latestRequests(attendanceIds: number[]): Promise<Map<number, ClockOutRequestDto>> {
  const rows = await repo.latestForAttendance(attendanceIds);
  return new Map([...rows].map(([id, row]) => [id, toClockOutRequestDto(row)]));
}

/** The person asks for the time they really left a shift that was closed for them. */
export async function requestClockOut(
  userId: number,
  attendanceId: number,
  input: { clockOutUtc: string; reason: string },
): Promise<ClockOutRequestDto> {
  const record = await attendanceRepo.findAttendanceById(attendanceId);
  if (!record || record.UserId !== userId) throw AppError.notFound('Attendance record not found');
  if (!record.MissedClockOut || !record.ClockOutUtc) {
    throw new AppError(
      409,
      'NOT_MISSED_CLOCK_OUT',
      'Only a shift that was closed for you can be corrected here',
    );
  }
  const workDate = fromDateColumn(record.WorkDate);
  if (workDate < earliestCorrectableDate()) {
    throw new AppError(
      409,
      'REQUEST_WINDOW_CLOSED',
      `Corrections can be requested for the last ${CLOCK_OUT_REQUEST_DAYS} days only. Ask your admin.`,
    );
  }
  const latest = (await repo.latestForAttendance([attendanceId])).get(attendanceId);
  if (latest?.Status === 'PENDING') {
    throw new AppError(
      409,
      'REQUEST_PENDING',
      'You already asked for this shift; your admin has not answered yet',
    );
  }
  if (latest?.Status === 'APPROVED') {
    throw new AppError(409, 'ALREADY_CORRECTED', 'This shift was already corrected');
  }

  const requested = new Date(Math.floor(new Date(input.clockOutUtc).getTime() / 1000) * 1000);
  const fail = (message: string) =>
    AppError.validation(message, { fields: [{ field: 'clockOutUtc', message }] });
  if (requested.getTime() <= record.ClockInUtc.getTime()) throw fail('must be after your clock-in');
  if (requested.getTime() > Date.now()) throw fail('cannot be in the future');
  if (requested.getTime() - record.ClockInUtc.getTime() > 24 * 3_600_000) {
    throw fail('must be within 24 hours of your clock-in');
  }

  let id: number;
  try {
    id = await repo.insertRequest({
      attendanceId,
      userId,
      recorded: record.ClockOutUtc,
      requested,
      reason: input.reason,
    });
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw new AppError(
        409,
        'REQUEST_PENDING',
        'You already asked for this shift; your admin has not answered yet',
      );
    }
    throw err;
  }
  const row = (await repo.findRequest(id))!;
  const tz = shiftTimezone(row);
  void adminIdsForOffice(row.OfficeId)
    .then((admins) =>
      pushService.notifyUsers(admins, {
        title: 'Clock-out correction requested',
        body: `${row.UserName} left at ${toLocalTime(requested, tz)} on ${workDate}, not ${toLocalTime(
          record.ClockOutUtc!,
          tz,
        )}: ${input.reason}`,
        data: { type: 'CLOCK_OUT_REQUEST', requestId: String(id) },
      }),
    )
    .catch(() => undefined);
  return toClockOutRequestDto(row);
}

export async function listForAdmin(
  actor: AuthUser,
  query: { status: repo.ClockOutRequestStatus; officeId?: number },
): Promise<ClockOutRequestDto[]> {
  const officeIds = officeFilter(await scopeOf(actor), query.officeId);
  return (await repo.listRequests(query.status, officeIds)).map(toClockOutRequestDto);
}

/** Approving moves the shift's clock-out to the requested time; rejecting (with a note) leaves it as it was. */
export async function review(
  actor: AuthUser,
  requestId: number,
  input: { decision: 'APPROVE' | 'REJECT'; note?: string | null },
): Promise<ClockOutRequestDto> {
  const row = await repo.findRequest(requestId);
  if (!row) throw AppError.notFound('Request not found');
  await assertUserInScope(actor, row.UserId);
  const note = input.note?.trim() || null;
  if (input.decision === 'REJECT' && !note) {
    throw AppError.validation('Say why the request is not approved', {
      fields: [{ field: 'note', message: 'required when rejecting' }],
    });
  }
  const notWaiting = () =>
    new AppError(409, 'REQUEST_NOT_PENDING', 'This request was already answered', { status: row.Status });

  if (input.decision === 'APPROVE') {
    await withTransaction(async (tx) => {
      if (!(await repo.decideRequest(requestId, 'APPROVED', actor.id, note, tx))) throw notWaiting();
      const record = await attendanceRepo.findAttendanceById(row.AttendanceId, tx);
      if (!record) throw AppError.notFound('Attendance record not found');
      await attendanceRepo.updateAttendanceTimes(
        row.AttendanceId,
        {
          clockInUtc: record.ClockInUtc,
          clockOutUtc: row.RequestedClockOutUtc,
          isLate: record.IsLate,
          editedBy: actor.id,
          reason: `Missed clock-out, corrected on request: ${row.Reason}`,
        },
        tx,
      );
      await breaksRepo.recountBreakMinutes(row.AttendanceId, tx);
    });
  } else if (!(await repo.decideRequest(requestId, 'REJECTED', actor.id, note))) {
    throw notWaiting();
  }

  const updated = (await repo.findRequest(requestId))!;
  const workDate = fromDateColumn(updated.WorkDate);
  const tz = shiftTimezone(updated);
  void pushService.notifyUsers([updated.UserId], {
    title: input.decision === 'APPROVE' ? 'Clock-out corrected' : 'Clock-out correction not approved',
    body:
      input.decision === 'APPROVE'
        ? `Your shift on ${workDate} now ends at ${toLocalTime(updated.RequestedClockOutUtc, tz)}.`
        : `Your shift on ${workDate} stays at ${toLocalTime(updated.RecordedClockOutUtc, tz)}: ${note}`,
    data: { type: 'CLOCK_OUT_REVIEWED', attendanceId: String(updated.AttendanceId) },
  });
  realtime.attendanceChanged(updated.UserId);
  return toClockOutRequestDto(updated);
}
