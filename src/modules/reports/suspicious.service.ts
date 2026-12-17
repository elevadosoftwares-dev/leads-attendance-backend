import { createRequest, fromDateColumn } from '../../db/pool';
import { isoUtc, toLocalTime } from '../../utils/time';
import type { AuthUser } from '../auth/auth.types';
import { shiftTimezone } from '../attendance/attendance.mapper';
import { listSuspicious, type SuspiciousRow } from '../attendance/device.repository';
import { officeClause, officeFilter, scopeOf } from '../offices/office-scope';
import { userRef, type UserRef } from '../users/users.mapper';
import type { ReportRange } from './reports.service';
import { toCsv } from './reports.service';

/*
 * Suspicious clock-ins: attendance that may have been made for someone else ("buddy punching"), judged by the
 * phone it was made on. Nothing here was refused; it is for an admin to look into.
 */

export type SuspiciousSeverity = 'HIGH' | 'MEDIUM' | 'LOW';

export type SuspiciousReasonCode =
  /** Someone else clocked in or out on the same phone that day. */
  | 'SHARED_DEVICE'
  /** Clocked in on a phone registered to someone else. */
  | 'OTHER_USERS_DEVICE'
  /** Clocked in on a phone other than the person's registered one. */
  | 'NEW_DEVICE'
  /** Clocked out on a phone other than the one clocked in on. */
  | 'CLOCK_OUT_OTHER_DEVICE'
  /** The app sent no phone details (an older app version, or a direct API call). */
  | 'NO_DEVICE_INFO';

export interface SuspiciousReason {
  code: SuspiciousReasonCode;
  severity: SuspiciousSeverity;
  message: string;
}

export interface DeviceDto {
  name: string | null;
  platform: string | null;
}

export interface SuspiciousClockIn {
  attendanceId: number;
  workDate: string;
  user: UserRef;
  /** Home office. */
  office: { id: number; name: string };
  clockInUtc: string;
  clockOutUtc: string | null;
  /** The timezone the shift's local times are shown in. */
  timezone: string;
  clockInDevice: DeviceDto | null;
  clockOutDevice: DeviceDto | null;
  /** The person's registered phone now (it may have been reset since). */
  registeredDevice: DeviceDto | null;
  /** People who clocked in or out on the same phone that day. */
  sharedWith: UserRef[];
  /** The worst of the reasons. */
  severity: SuspiciousSeverity;
  reasons: SuspiciousReason[];
}

export interface SuspiciousReport {
  from: string;
  to: string;
  items: SuspiciousClockIn[];
  totals: { records: number; people: number; high: number; medium: number; low: number };
}

const SEVERITY_RANK: Record<SuspiciousSeverity, number> = { HIGH: 0, MEDIUM: 1, LOW: 2 };

const device = (name: string | null, platform: string | null): DeviceDto | null =>
  name === null && platform === null ? null : { name, platform };

const phone = (d: DeviceDto | null) => (d?.name ? ` (${d.name})` : '');

function reasonsFor(row: SuspiciousRow, sharedWith: UserRef[]): SuspiciousReason[] {
  const reasons: SuspiciousReason[] = [];
  if (sharedWith.length > 0) {
    reasons.push({
      code: 'SHARED_DEVICE',
      severity: 'HIGH',
      message: `The same phone was used by ${sharedWith.map((u) => u.name).join(', ')} on this day`,
    });
  }
  if (row.InDeviceCheck === 'OTHER_USER') {
    reasons.push({
      code: 'OTHER_USERS_DEVICE',
      severity: 'HIGH',
      message: row.DeviceOwnerName
        ? `Clocked in on the phone registered to ${row.DeviceOwnerName}`
        : 'Clocked in on a phone registered to someone else',
    });
  }
  if (row.InDeviceCheck === 'MISMATCH') {
    const registered = device(row.RegisteredDeviceName, row.RegisteredDevicePlatform);
    reasons.push({
      code: 'NEW_DEVICE',
      severity: 'MEDIUM',
      message: `Clocked in on a different phone from the registered one${phone(registered)}`,
    });
  }
  if (row.OutOtherDevice) {
    reasons.push({
      code: 'CLOCK_OUT_OTHER_DEVICE',
      severity: 'MEDIUM',
      message: 'Clocked out on a different phone from the one clocked in on',
    });
  }
  if (row.InDeviceCheck === 'MISSING') {
    reasons.push({
      code: 'NO_DEVICE_INFO',
      severity: 'LOW',
      message: 'The app sent no phone details (an older app version?)',
    });
  }
  return reasons.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]);
}

/** Groups the per-shared-person rows into one item per attendance record. */
export function toSuspiciousItems(rows: SuspiciousRow[]): SuspiciousClockIn[] {
  const byId = new Map<number, { row: SuspiciousRow; shared: Map<number, UserRef> }>();
  for (const row of rows) {
    let entry = byId.get(row.AttendanceId);
    if (!entry) {
      entry = { row, shared: new Map() };
      byId.set(row.AttendanceId, entry);
    }
    if (row.SharedUserId !== null && row.SharedUserName !== null) {
      entry.shared.set(row.SharedUserId, userRef(row.SharedUserId, row.SharedUserName));
    }
  }
  const items: SuspiciousClockIn[] = [];
  for (const { row, shared } of byId.values()) {
    const sharedWith = [...shared.values()];
    const reasons = reasonsFor(row, sharedWith);
    if (reasons.length === 0) continue;
    items.push({
      attendanceId: row.AttendanceId,
      workDate: fromDateColumn(row.WorkDate),
      user: userRef(row.UserId, row.Name),
      office: { id: row.OfficeId, name: row.OfficeName },
      clockInUtc: isoUtc(row.ClockInUtc),
      clockOutUtc: isoUtc(row.ClockOutUtc),
      timezone: shiftTimezone(row),
      clockInDevice: device(row.InDeviceName, row.InDevicePlatform),
      clockOutDevice: device(row.OutDeviceName, row.OutDevicePlatform),
      registeredDevice: device(row.RegisteredDeviceName, row.RegisteredDevicePlatform),
      sharedWith,
      severity: reasons[0]!.severity,
      reasons,
    });
  }
  // Newest day first; on a day, the worst first, then by name.
  return items.sort(
    (a, b) =>
      b.workDate.localeCompare(a.workDate) ||
      SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
      a.user.name.localeCompare(b.user.name) ||
      a.attendanceId - b.attendanceId,
  );
}

export async function suspiciousReport(actor: AuthUser, range: ReportRange): Promise<SuspiciousReport> {
  const officeIds = officeFilter(await scopeOf(actor), range.officeId);
  const request = await createRequest();
  const offices = officeClause(request, 'u.OfficeId', officeIds);
  const items = toSuspiciousItems(await listSuspicious(request, range.from, range.to, offices));
  const count = (s: SuspiciousSeverity) => items.filter((i) => i.severity === s).length;
  return {
    from: range.from,
    to: range.to,
    items,
    totals: {
      records: items.length,
      people: new Set(items.map((i) => i.user.id)).size,
      high: count('HIGH'),
      medium: count('MEDIUM'),
      low: count('LOW'),
    },
  };
}

const deviceText = (d: DeviceDto | null) => (d ? [d.name, d.platform].filter(Boolean).join(' · ') : '');

export function suspiciousCsv(report: SuspiciousReport): string {
  return toCsv(
    [
      'Date',
      'Employee',
      'Office',
      'Clock in',
      'Clock out',
      'Severity',
      'Reasons',
      'Clock-in phone',
      'Clock-out phone',
      'Registered phone',
      'Same phone as',
    ],
    report.items.map((i) => [
      i.workDate,
      i.user.name,
      i.office.name,
      toLocalTime(new Date(i.clockInUtc), i.timezone),
      i.clockOutUtc ? toLocalTime(new Date(i.clockOutUtc), i.timezone) : '',
      i.severity,
      i.reasons.map((r) => r.message).join('; '),
      deviceText(i.clockInDevice),
      deviceText(i.clockOutDevice),
      deviceText(i.registeredDevice),
      i.sharedWith.map((u) => u.name).join(', '),
    ]),
  );
}
