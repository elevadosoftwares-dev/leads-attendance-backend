import { createRequest, sql } from '../../db/pool';
import type { AnnouncementAudience, AnnouncementCategory } from './announcements.schemas';

export interface AnnouncementRow {
  AnnouncementId: number;
  Title: string;
  Body: string;
  Category: AnnouncementCategory;
  IsPinned: boolean;
  Audience: AnnouncementAudience;
  CreatedUtc: Date;
  CreatedBy: number;
  AuthorName: string;
}

const SELECT = `
  SELECT a.AnnouncementId, a.Title, a.Body, a.Category, a.IsPinned, a.Audience, a.CreatedUtc, a.CreatedBy,
         u.Name AS AuthorName
    FROM dbo.Announcements a JOIN dbo.Users u ON u.UserId = a.CreatedBy`;

/** Employees see announcements for everyone; admins also see the admins-only ones. */
export interface AnnouncementFilter {
  category?: AnnouncementCategory;
  includeAdminOnly: boolean;
}

const VISIBLE = `a.IsDeleted = 0 AND (@category IS NULL OR a.Category = @category)
  AND (@adminOnly = 1 OR a.Audience = N'ALL')`;

export async function listPinned(filter: AnnouncementFilter): Promise<AnnouncementRow[]> {
  const request = await createRequest();
  const result = await request
    .input('category', sql.NVarChar(20), filter.category ?? null)
    .input('adminOnly', sql.Bit, filter.includeAdminOnly)
    .query<AnnouncementRow>(
      `${SELECT} WHERE ${VISIBLE} AND a.IsPinned = 1 ORDER BY a.CreatedUtc DESC, a.AnnouncementId DESC`,
    );
  return result.recordset;
}

export async function listUnpinned(
  filter: AnnouncementFilter,
  page: number,
  pageSize: number,
): Promise<{ rows: AnnouncementRow[]; total: number }> {
  const request = await createRequest();
  request
    .input('category', sql.NVarChar(20), filter.category ?? null)
    .input('adminOnly', sql.Bit, filter.includeAdminOnly)
    .input('offset', sql.Int, (page - 1) * pageSize)
    .input('pageSize', sql.Int, pageSize);
  const where = `WHERE ${VISIBLE} AND a.IsPinned = 0`;
  const result = await request.query(
    `SELECT COUNT(*) AS Total FROM dbo.Announcements a ${where};
     ${SELECT} ${where}
     ORDER BY a.CreatedUtc DESC, a.AnnouncementId DESC
     OFFSET @offset ROWS FETCH NEXT @pageSize ROWS ONLY;`,
  );
  const recordsets = result.recordsets as unknown as [[{ Total: number }], AnnouncementRow[]];
  return { total: recordsets[0][0].Total, rows: recordsets[1] };
}

export async function findAnnouncement(id: number): Promise<AnnouncementRow | null> {
  const request = await createRequest();
  const result = await request
    .input('id', sql.Int, id)
    .query<AnnouncementRow>(`${SELECT} WHERE a.AnnouncementId = @id AND a.IsDeleted = 0`);
  return result.recordset[0] ?? null;
}

export interface NewAnnouncement {
  title: string;
  body: string;
  category: AnnouncementCategory;
  isPinned: boolean;
  audience: AnnouncementAudience;
  createdBy: number;
}

export async function insertAnnouncement(a: NewAnnouncement): Promise<number> {
  const request = await createRequest();
  const result = await request
    .input('title', sql.NVarChar(200), a.title)
    .input('body', sql.NVarChar(sql.MAX), a.body)
    .input('category', sql.NVarChar(20), a.category)
    .input('isPinned', sql.Bit, a.isPinned)
    .input('audience', sql.NVarChar(10), a.audience)
    .input('createdBy', sql.Int, a.createdBy)
    .query<{ AnnouncementId: number }>(
      `INSERT INTO dbo.Announcements (Title, Body, Category, IsPinned, Audience, CreatedBy)
       OUTPUT INSERTED.AnnouncementId
       VALUES (@title, @body, @category, @isPinned, @audience, @createdBy)`,
    );
  return result.recordset[0]!.AnnouncementId;
}

export type AnnouncementUpdate = Partial<Omit<NewAnnouncement, 'createdBy'>>;

/** Returns false when the announcement doesn't exist or was deleted. */
export async function updateAnnouncement(id: number, changes: AnnouncementUpdate): Promise<boolean> {
  const request = await createRequest();
  const sets: string[] = [];
  if (changes.title !== undefined) {
    request.input('title', sql.NVarChar(200), changes.title);
    sets.push('Title = @title');
  }
  if (changes.body !== undefined) {
    request.input('body', sql.NVarChar(sql.MAX), changes.body);
    sets.push('Body = @body');
  }
  if (changes.category !== undefined) {
    request.input('category', sql.NVarChar(20), changes.category);
    sets.push('Category = @category');
  }
  if (changes.isPinned !== undefined) {
    request.input('isPinned', sql.Bit, changes.isPinned);
    sets.push('IsPinned = @isPinned');
  }
  if (changes.audience !== undefined) {
    request.input('audience', sql.NVarChar(10), changes.audience);
    sets.push('Audience = @audience');
  }
  sets.push('UpdatedUtc = SYSUTCDATETIME()');
  const result = await request
    .input('id', sql.Int, id)
    .query(`UPDATE dbo.Announcements SET ${sets.join(', ')} WHERE AnnouncementId = @id AND IsDeleted = 0`);
  return result.rowsAffected[0] === 1;
}

export async function softDeleteAnnouncement(id: number): Promise<boolean> {
  const request = await createRequest();
  const result = await request.input('id', sql.Int, id).query(
    `UPDATE dbo.Announcements SET IsDeleted = 1, UpdatedUtc = SYSUTCDATETIME()
       WHERE AnnouncementId = @id AND IsDeleted = 0`,
  );
  return result.rowsAffected[0] === 1;
}
