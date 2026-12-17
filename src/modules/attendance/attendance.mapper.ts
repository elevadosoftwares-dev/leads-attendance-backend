import { fromDateColumn } from '../../db/pool';
import { companyTimezone, isoUtc } from '../../utils/time';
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
  /**
   * The company timezone (IANA) the shift was recorded under. Its local times are shown in this zone, so a later
   * change of the company timezone doesn't shift them.
   */
  timezone: string;
  /** Minutes of finished breaks, already taken off `durationMinutes`. */
  breakMinutes: number;
  /** The break in progress when the person has stepped out of an open shift. */
  onBreak: OpenBreakDto | null;
  /**
   * The person forgot to clock out and the shift was closed for them at their shift end. Stays true after a
   * correction (see `correction` for who changed the time).
   */
  missedClockOut: boolean;
}

export interface OpenBreakDto {
  reason: string;
  note: string | null;
  startUtc: string;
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
    timezone: shiftTimezone(row),
    breakMinutes: row.BreakMinutes ?? 0,
    missedClockOut: Boolean(row.MissedClockOut),
    onBreak:
      row.OpenBreakReason && row.OpenBreakStartUtc
        ? { reason: row.OpenBreakReason, note: row.OpenBreakNote, startUtc: isoUtc(row.OpenBreakStartUtc) }
        : null,
  };
}

/** The timezone of a shift's local times: the one it was recorded under, else the current company timezone. */
export function shiftTimezone(row: { Timezone?: string | null }): string {
  return row.Timezone ?? companyTimezone();
}
