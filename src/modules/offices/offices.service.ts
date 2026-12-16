import { fromTimeColumn, withTransaction } from '../../db/pool';
import { realtime } from '../../services/realtime.service';
import { AppError } from '../../utils/AppError';
import { assertShiftOrder } from '../../utils/shift';
import { companyTimezone, setCompanyTimezone } from '../../utils/time';
import type { AuthUser } from '../auth/auth.types';
import * as companyRepo from './company.repository';
import { officeFilter, scopeOf, inScope, outsideScope } from './office-scope';
import * as repo from './offices.repository';
import type { CreateOfficeInput, UpdateCompanyInput, UpdateOfficeInput } from './offices.schemas';

/*
 * Offices: the super admin creates, edits, retires and restores them. Admins read the offices they manage.
 * Retiring keeps the office (and the attendance recorded there) but hides it from clock-in, sign-up and pickers.
 */

const toSettings = (row: repo.OfficeRow) => repo.toOfficeSettingsDto(row, companyTimezone());

async function requireOffice(officeId: number): Promise<repo.OfficeRow> {
  const office = await repo.findOffice(officeId);
  if (!office) throw AppError.notFound('Office not found');
  return office;
}

export async function listOffices(
  actor: AuthUser,
  opts: { includeInactive?: boolean } = {},
): Promise<repo.OfficeListItemDto[]> {
  const scope = await scopeOf(actor);
  const rows = await repo.listOffices(officeFilter(scope), opts);
  return rows.map((r) => ({ ...toSettings(r), employeeCount: r.EmployeeCount }));
}

export async function getOffice(actor: AuthUser, officeId: number): Promise<repo.OfficeSettingsDto> {
  const office = await requireOffice(officeId);
  if (!inScope(await scopeOf(actor), officeId)) throw outsideScope();
  return toSettings(office);
}

export async function createOffice(input: CreateOfficeInput): Promise<repo.OfficeSettingsDto> {
  assertShiftOrder(input.defaultShiftStart, input.defaultShiftEnd, 'defaultShiftEnd');
  const id = await repo.insertOffice(input);
  realtime.attendanceChanged();
  return toSettings((await repo.findOffice(id))!);
}

/**
 * New geofence and grace minutes apply to the next clock-in; attendance already recorded is not re-evaluated.
 * `timezone` (older apps) changes the company timezone.
 */
export async function updateOffice(
  officeId: number,
  input: UpdateOfficeInput,
): Promise<repo.OfficeSettingsDto> {
  const { applyShiftToAllUsers, timezone, ...changes } = input;
  const office = await requireOffice(officeId);
  const shiftStart = changes.defaultShiftStart ?? fromTimeColumn(office.DefaultShiftStart);
  const shiftEnd = changes.defaultShiftEnd ?? fromTimeColumn(office.DefaultShiftEnd);
  assertShiftOrder(shiftStart, shiftEnd, 'defaultShiftEnd');
  await withTransaction(async (tx) => {
    await repo.updateOffice(officeId, changes, tx);
    // Both times, so nobody is left with a start after their old end (or the reverse).
    if (applyShiftToAllUsers) await repo.setShiftForOffice(officeId, { shiftStart, shiftEnd }, tx);
    if (timezone) await companyRepo.setCompanyTimezoneRow(timezone, tx);
  });
  if (timezone) setCompanyTimezone(timezone);
  realtime.attendanceChanged();
  return toSettings((await repo.findOffice(officeId))!);
}

/** Retires an office. Refused while anyone still has it as their home office. */
export async function deactivateOffice(officeId: number): Promise<repo.OfficeSettingsDto> {
  await withTransaction(async (tx) => {
    const office = await repo.findOffice(officeId, tx);
    if (!office) throw AppError.notFound('Office not found');
    if (!office.IsActive) return;
    const people = await repo.countActiveHomeUsers(officeId, tx);
    if (people > 0) {
      throw new AppError(
        409,
        'OFFICE_IN_USE',
        `Move the ${people} ${people === 1 ? 'person' : 'people'} based at this office to another office first`,
        { userCount: people },
      );
    }
    const active = await repo.listOffices(null);
    if (active.length <= 1) {
      throw new AppError(409, 'LAST_OFFICE', 'At least one office must stay active');
    }
    await repo.setOfficeActive(officeId, false, tx);
  });
  realtime.attendanceChanged();
  return toSettings((await repo.findOffice(officeId))!);
}

export async function reactivateOffice(officeId: number): Promise<repo.OfficeSettingsDto> {
  await requireOffice(officeId);
  await repo.setOfficeActive(officeId, true);
  realtime.attendanceChanged();
  return toSettings((await repo.findOffice(officeId))!);
}

/** Public: the active offices, so a new employee can pick theirs when signing up. */
export async function listOfficeNames(): Promise<{ id: number; name: string }[]> {
  return (await repo.listActiveOfficeNames()).map((o) => ({ id: o.OfficeId, name: o.Name }));
}

// ---------- The admin's own office (older apps: GET/PATCH /admin/office) ----------

async function requireHomeOffice(actor: AuthUser): Promise<repo.OfficeRow> {
  const office = await repo.findOfficeForUser(actor.id);
  if (!office) throw AppError.notFound('No office is assigned to your account');
  return office;
}

export async function getOwnOffice(actor: AuthUser): Promise<repo.OfficeSettingsDto> {
  return toSettings(await requireHomeOffice(actor));
}

export async function updateOwnOffice(
  actor: AuthUser,
  input: UpdateOfficeInput,
): Promise<repo.OfficeSettingsDto> {
  return updateOffice((await requireHomeOffice(actor)).OfficeId, input);
}

// ---------- Company ----------

export interface CompanySettingsDto {
  timezone: string;
}

export function getCompanySettings(): CompanySettingsDto {
  return { timezone: companyTimezone() };
}

/** A new timezone applies at once to work dates, lateness and the job schedules; apps read it from the profile. */
export async function updateCompanySettings(input: UpdateCompanyInput): Promise<CompanySettingsDto> {
  await companyRepo.setCompanyTimezoneRow(input.timezone);
  setCompanyTimezone(input.timezone);
  realtime.attendanceChanged();
  return getCompanySettings();
}

/** Loads the company timezone from the database (called at startup). */
export async function loadCompanyTimezone(): Promise<string> {
  const settings = await companyRepo.getCompanySettings();
  if (settings) setCompanyTimezone(settings.Timezone);
  return companyTimezone();
}
