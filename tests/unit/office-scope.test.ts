import sql from 'mssql';
import { describe, expect, it } from 'vitest';
import {
  ALL_OFFICES,
  inScope,
  officeClause,
  officeFilter,
  type OfficeScope,
} from '../../src/modules/offices/office-scope';
import { ALL_OFFICES_ROOM, officeRoom, userRoom } from '../../src/services/realtime.service';
import { AppError } from '../../src/utils/AppError';

const two: OfficeScope = { officeIds: [1, 2] };
const none: OfficeScope = { officeIds: [] };

describe('inScope', () => {
  it('lets the super admin see every office', () => {
    expect(inScope(ALL_OFFICES, 1)).toBe(true);
    expect(inScope(ALL_OFFICES, 999)).toBe(true);
  });

  it('limits an admin to their offices', () => {
    expect(inScope(two, 1)).toBe(true);
    expect(inScope(two, 2)).toBe(true);
    expect(inScope(two, 3)).toBe(false);
    expect(inScope(none, 1)).toBe(false);
  });
});

describe('officeFilter', () => {
  it('returns the whole scope without a filter', () => {
    expect(officeFilter(ALL_OFFICES)).toBeNull();
    expect(officeFilter(two)).toEqual([1, 2]);
  });

  it('narrows to one office inside the scope', () => {
    expect(officeFilter(ALL_OFFICES, 7)).toEqual([7]);
    expect(officeFilter(two, 2)).toEqual([2]);
  });

  it('refuses an office outside the scope with 403', () => {
    let error: unknown;
    try {
      officeFilter(two, 3);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).status).toBe(403);
  });
});

describe('officeClause', () => {
  it('matches everything for null and nothing for an empty list', () => {
    const r = new sql.Request();
    expect(officeClause(r, 'u.OfficeId', null)).toBe('1 = 1');
    expect(officeClause(r, 'u.OfficeId', [])).toBe('1 = 0');
  });

  it('binds each id as a parameter', () => {
    const r = new sql.Request();
    const clause = officeClause(r, 'u.OfficeId', [4, 9]);
    expect(clause).toMatch(/^u\.OfficeId IN \(@scopeOffice\w*, @scopeOffice\w*\)$/);
    expect(Object.keys(r.parameters)).toHaveLength(2);
    expect(Object.values(r.parameters).map((p) => p.value)).toEqual([4, 9]);
  });
});

describe('socket rooms', () => {
  it('names rooms per user, per office and for the whole company', () => {
    expect(userRoom(5)).toBe('user:5');
    expect(officeRoom(3)).toBe('office:3');
    expect(ALL_OFFICES_ROOM).toBe('offices:all');
  });
});
