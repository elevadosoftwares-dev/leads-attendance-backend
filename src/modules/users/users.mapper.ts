import { fromTimeColumn } from '../../db/pool';
import { initialsOf } from '../../utils/format';
import type { Role } from '../auth/auth.types';
import { companyTimezone, isoUtc } from '../../utils/time';
import type { UserRow, UserStatus } from './users.repository';

export interface UserDto {
  id: number;
  name: string;
  email: string;
  role: Role;
  initials: string;
  shiftStart: string;
  shiftEnd: string;
  officeId: number;
  officeName: string;
  /** The company timezone (IANA name) that the app shows times in. */
  timezone: string;
}

export interface UserRef {
  id: number;
  name: string;
  initials: string;
}

export function toUserDto(row: UserRow): UserDto {
  return {
    id: row.UserId,
    name: row.Name,
    email: row.Email,
    role: row.Role,
    initials: initialsOf(row.Name),
    shiftStart: fromTimeColumn(row.ShiftStart),
    shiftEnd: fromTimeColumn(row.ShiftEnd),
    officeId: row.OfficeId,
    officeName: row.OfficeName,
    timezone: companyTimezone(),
  };
}

export function userRef(id: number, name: string): UserRef {
  return { id, name, initials: initialsOf(name) };
}

/** A user as the admin user-management screens see it. */
export interface AdminUserDto {
  id: number;
  name: string;
  email: string;
  role: Role;
  initials: string;
  status: UserStatus;
  shiftStart: string;
  shiftEnd: string;
  createdUtc: string;
  /** Home office. */
  office: { id: number; name: string };
  /**
   * Other offices: for an employee, where they may also clock in; for an admin, other offices they manage.
   */
  linkedOffices: { id: number; name: string }[];
  /** The phone this person's clock-ins are checked against; null until their first clock-in from the app. */
  device: RegisteredDeviceDto | null;
}

export interface RegisteredDeviceDto {
  /** As the app named it, e.g. "Samsung SM-A515F" (null if the app sent no name). */
  name: string | null;
  platform: string | null;
  registeredUtc: string;
}

export function registeredDeviceOf(row: UserRow): RegisteredDeviceDto | null {
  if (row.DeviceHash === null || row.DeviceRegisteredUtc === null) return null;
  return {
    name: row.DeviceName,
    platform: row.DevicePlatform,
    registeredUtc: isoUtc(row.DeviceRegisteredUtc),
  };
}

export function toAdminUserDto(
  row: UserRow,
  linkedOffices: { id: number; name: string }[] = [],
): AdminUserDto {
  return {
    id: row.UserId,
    name: row.Name,
    email: row.Email,
    role: row.Role,
    initials: initialsOf(row.Name),
    status: row.Status,
    shiftStart: fromTimeColumn(row.ShiftStart),
    shiftEnd: fromTimeColumn(row.ShiftEnd),
    createdUtc: isoUtc(row.CreatedUtc),
    office: { id: row.OfficeId, name: row.OfficeName },
    linkedOffices,
    device: registeredDeviceOf(row),
  };
}
