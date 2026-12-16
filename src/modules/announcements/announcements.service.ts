import { pushService } from '../../services/push.service';
import { AppError } from '../../utils/AppError';
import { isoUtc } from '../../utils/time';
import { isAdminRole, type AuthUser } from '../auth/auth.types';
import * as repo from './announcements.repository';
import type {
  AnnouncementAudience,
  AnnouncementCategory,
  CreateAnnouncementInput,
  UpdateAnnouncementInput,
} from './announcements.schemas';

export interface AnnouncementDto {
  id: number;
  title: string;
  body: string;
  category: AnnouncementCategory;
  isPinned: boolean;
  /** ALL: everyone. ADMINS: admins and the super admin only. */
  audience: AnnouncementAudience;
  createdUtc: string;
  author: { id: number; name: string };
}

function toDto(row: repo.AnnouncementRow): AnnouncementDto {
  return {
    id: row.AnnouncementId,
    title: row.Title,
    body: row.Body,
    category: row.Category,
    isPinned: row.IsPinned,
    audience: row.Audience,
    createdUtc: isoUtc(row.CreatedUtc),
    author: { id: row.CreatedBy, name: row.AuthorName },
  };
}

const notFound = () => AppError.notFound('Announcement not found');

/** Employees never see admins-only announcements (not even that they exist). */
const canSee = (viewer: AuthUser, row: repo.AnnouncementRow) =>
  row.Audience === 'ALL' || isAdminRole(viewer.role);

export async function list(
  viewer: AuthUser,
  category: AnnouncementCategory | undefined,
  page: number,
  pageSize: number,
) {
  const filter = { category, includeAdminOnly: isAdminRole(viewer.role) };
  const [pinned, { rows, total }] = await Promise.all([
    repo.listPinned(filter),
    repo.listUnpinned(filter, page, pageSize),
  ]);
  return { pinned: pinned.map(toDto), items: rows.map(toDto), page, pageSize, total };
}

async function load(viewer: AuthUser, id: number): Promise<repo.AnnouncementRow> {
  const row = await repo.findAnnouncement(id);
  if (!row || !canSee(viewer, row)) throw notFound();
  return row;
}

export async function get(viewer: AuthUser, id: number): Promise<AnnouncementDto> {
  return toDto(await load(viewer, id));
}

/** Admins-only announcements are posted, changed and removed by the super admin. */
function assertCanManage(actor: AuthUser, audience: AnnouncementAudience | undefined, what: string): void {
  if (audience === 'ADMINS' && actor.role !== 'SUPER_ADMIN') {
    throw AppError.forbidden(`Only the super admin can ${what} announcements for admins`);
  }
}

function notifyAudience(a: AnnouncementDto): void {
  const preview = a.body.length > 140 ? `${a.body.slice(0, 137)}…` : a.body;
  void pushService.notifyAllActive(
    {
      title: a.title,
      body: preview,
      data: { type: 'ANNOUNCEMENT', announcementId: String(a.id), category: a.category },
    },
    a.audience === 'ADMINS' ? ['ADMIN', 'SUPER_ADMIN'] : undefined,
  );
}

export async function create(actor: AuthUser, input: CreateAnnouncementInput): Promise<AnnouncementDto> {
  assertCanManage(actor, input.audience, 'post');
  const id = await repo.insertAnnouncement({
    title: input.title,
    body: input.body,
    category: input.category,
    isPinned: input.isPinned,
    audience: input.audience,
    createdBy: actor.id,
  });
  const created = await get(actor, id);
  if (input.notify) notifyAudience(created);
  return created;
}

export async function update(
  actor: AuthUser,
  id: number,
  input: UpdateAnnouncementInput,
): Promise<AnnouncementDto> {
  const current = await load(actor, id);
  assertCanManage(actor, current.Audience, 'change');
  assertCanManage(actor, input.audience, 'change');
  const { notify, ...changes } = input;
  if (!(await repo.updateAnnouncement(id, changes))) throw notFound();
  const updated = await get(actor, id);
  if (notify) notifyAudience(updated);
  return updated;
}

export async function remove(actor: AuthUser, id: number): Promise<void> {
  const current = await load(actor, id);
  assertCanManage(actor, current.Audience, 'delete');
  if (!(await repo.softDeleteAnnouncement(id))) throw notFound();
}
