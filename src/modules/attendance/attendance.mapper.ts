import { fromDateColumn } from '../../db/pool';
import { isoUtc } from '../../utils/time';
import type { AttendanceRow } from './attendance.repository';

export interface AttendanceDto {
  id: number;
  workDate: string;
  clockInUtc: string;
  clockOutUtc: string | null;
  durationMinutes: number | null;
  method: 'GEOFENCE' | 'MANUAL';
  isLate: boolean;
  clockInDistanceMeters: number | null;
  /** The office whose geofence the shift was clocked in at. */
  office: { id: number; name: string } | null;
  /** Why an admin recorded it by hand (MANUAL records). */
  manualReason: string | null;
  /** The latest correction of the times by an admin, if any. */
  correction: AttendanceCorrectionDto | null;
}

export interface AttendanceCorrectionDto {
  by: { id: number; name: string };
  utc: string;
  reason: string;
}

export function correctionOf(row: AttendanceRow): AttendanceCorrectionDto | null {
  if (row.EditedBy === null || row.EditedUtc === null) return null;
  return {
    by: { id: row.EditedBy, name: row.EditedByName ?? '' },
    utc: isoUtc(row.EditedUtc),
    reason: row.EditReason ?? '',
  };
}

export function toAttendanceDto(row: AttendanceRow): AttendanceDto {
  return {
    id: row.AttendanceId,
    workDate: fromDateColumn(row.WorkDate),
    clockInUtc: isoUtc(row.ClockInUtc),
    clockOutUtc: isoUtc(row.ClockOutUtc),
    durationMinutes: row.DurationMinutes,
    method: row.Method,
    isLate: row.IsLate,
    clockInDistanceMeters: row.InDistanceMeters === null ? null : Math.round(Number(row.InDistanceMeters)),
    office:
      row.OfficeId !== null && row.OfficeName !== null ? { id: row.OfficeId, name: row.OfficeName } : null,
    manualReason: row.ManualReason,
    correction: correctionOf(row),
  };
}
