import type { Paginated } from '../../utils/apiResponse';
import { AppError } from '../../utils/AppError';
import { isoUtc } from '../../utils/time';
import * as repo from './notifications.repository';

/*
 * The in-app inbox. Every push the server sends is stored here first (see push.service), so it can be read later
 * even when the push was switched off, dismissed or never delivered.
 */

export interface NotificationDto {
  id: number;
  title: string;
  body: string;
  /** The push's data.type: TASK, LEAVE, LEAVE_REQUEST, ANNOUNCEMENT, SIGNUP, ATTENDANCE, SHIFT_REMINDER, SUSPICIOUS_CLOCK_IN, ... */
  type: string | null;
  /** The push's data payload (all strings), e.g. { taskId: "12" }. */
  data: Record<string, string>;
  createdUtc: string;
  readUtc: string | null;
}

export type NotificationPage = Paginated<NotificationDto> & { unread: number };

function parseData(raw: string | null): Record<string, string> {
  if (!raw) return {};
  try {
    const value: unknown = JSON.parse(raw);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, String(v)]));
  } catch {
    return {};
  }
}

export function toNotificationDto(row: repo.NotificationRow): NotificationDto {
  return {
    id: Number(row.NotificationId),
    title: row.Title,
    body: row.Body,
    type: row.Type,
    data: parseData(row.Data),
    createdUtc: isoUtc(row.CreatedUtc),
    readUtc: isoUtc(row.ReadUtc),
  };
}

export async function list(
  userId: number,
  query: { unreadOnly?: boolean; page: number; pageSize: number },
): Promise<NotificationPage> {
  const { rows, total, unread } = await repo.listForUser(userId, {
    unreadOnly: query.unreadOnly ?? false,
    page: query.page,
    pageSize: query.pageSize,
  });
  return { items: rows.map(toNotificationDto), page: query.page, pageSize: query.pageSize, total, unread };
}

export async function unreadCount(userId: number): Promise<{ unread: number }> {
  return { unread: await repo.unreadCount(userId) };
}

/** Marks some (or, without ids, all) of the user's notifications read. Returns the new unread count. */
export async function markRead(userId: number, ids?: number[]): Promise<{ unread: number }> {
  await repo.markRead(userId, ids);
  return unreadCount(userId);
}

export async function remove(userId: number, id: number): Promise<{ unread: number }> {
  if (!(await repo.deleteForUser(userId, id))) throw AppError.notFound('Notification not found');
  return unreadCount(userId);
}
