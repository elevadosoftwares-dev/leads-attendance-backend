import { createHash } from 'node:crypto';
import { logger } from '../../utils/logger';
import { pushService } from '../../services/push.service';
import { adminIdsForOffice } from '../offices/office-scope';
import type { UserRow } from '../users/users.repository';
import type { DeviceCheck } from './attendance.repository';
import type { DeviceInput } from './attendance.schemas';
import * as repo from './device.repository';
import type { StoredDevice } from './device.repository';

/*
 * Device binding against "buddy punching" (clocking in for someone else). Every employee has one registered phone:
 * the first one they clock in from, until an admin resets it. Nothing is ever refused over the device; clock-ins
 * and clock-outs that look like someone else's are flagged for admins (suspicious clock-ins report), and the
 * strongest signals also notify the person's admins at once.
 */

/** Phones are kept as a SHA-256 hash of the app's device id, never the raw id. */
export function toStoredDevice(input: DeviceInput | undefined): StoredDevice | null {
  if (!input) return null;
  return {
    hash: createHash('sha256').update(input.id, 'utf8').digest('hex'),
    name: input.name,
    platform: input.platform,
  };
}

export interface ClockInDeviceCheck {
  check: DeviceCheck;
  /** For OTHER_USER: the people this phone is registered to. */
  owners: string[];
}

/**
 * How the clock-in phone compares with the person's registered phone. A phone registered to someone else counts
 * as theirs even when the person has no phone yet, so it never becomes this person's phone.
 */
export async function checkClockInDevice(
  user: Pick<UserRow, 'UserId' | 'DeviceHash'>,
  device: StoredDevice | null,
): Promise<ClockInDeviceCheck> {
  if (!device) return { check: 'MISSING', owners: [] };
  if (user.DeviceHash === device.hash) return { check: 'MATCH', owners: [] };
  const owners = await repo.findDeviceOwners(device.hash, user.UserId);
  if (owners.length > 0) return { check: 'OTHER_USER', owners: owners.map((o) => o.Name) };
  return { check: user.DeviceHash === null ? 'REGISTERED' : 'MISMATCH', owners: [] };
}

/** After a clock-in went through: registers the phone when it was the person's first. */
export async function afterClockIn(
  userId: number,
  device: StoredDevice | null,
  check: DeviceCheck,
): Promise<void> {
  if (device && check === 'REGISTERED') await repo.registerDevice(userId, device);
}

const deviceLabel = (device: StoredDevice) => (device.name ? `a phone (${device.name})` : 'a phone');

const listNames = (names: string[]) =>
  names.length <= 1 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;

/**
 * Tells the person's admins at once about a clock-in or clock-out on a phone that belongs to, or was used today
 * by, someone else. Never throws: an alert must not fail the clock-in.
 */
export async function alertIfShared(args: {
  user: Pick<UserRow, 'UserId' | 'Name' | 'OfficeId'>;
  action: 'clocked in' | 'clocked out';
  attendanceId: number;
  workDate: string;
  device: StoredDevice | null;
  owners?: string[];
}): Promise<void> {
  const { user, device } = args;
  if (!device) return;
  try {
    const shared = (await repo.otherUsersOnDevice(device.hash, args.workDate, user.UserId)).map(
      (u) => u.Name,
    );
    const owners = args.owners ?? [];
    if (shared.length === 0 && owners.length === 0) return;
    const reasons: string[] = [];
    if (owners.length > 0) reasons.push(`registered to ${listNames(owners)}`);
    const sharedOnly = shared.filter((n) => !owners.includes(n));
    if (sharedOnly.length > 0) reasons.push(`used by ${listNames(sharedOnly)} today`);
    const admins = await adminIdsForOffice(user.OfficeId);
    if (admins.length === 0) return;
    await pushService.notifyUsers(admins, {
      title: 'Possible proxy attendance',
      body: `${user.Name} ${args.action} on ${deviceLabel(device)} ${reasons.join(' and ')}.`,
      data: {
        type: 'SUSPICIOUS_CLOCK_IN',
        attendanceId: String(args.attendanceId),
        workDate: args.workDate,
      },
    });
  } catch (err) {
    logger.error({ err }, 'Could not check or report a shared device');
  }
}
