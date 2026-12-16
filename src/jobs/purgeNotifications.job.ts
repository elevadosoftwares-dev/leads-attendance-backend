import { purgeOlderThan } from '../modules/notifications/notifications.repository';
import { logger } from '../utils/logger';

/** How long the in-app inbox keeps a notification. */
export const NOTIFICATION_RETENTION_DAYS = 90;

/** Daily: removes inbox notifications older than the retention period. */
export async function runPurgeNotifications(days = NOTIFICATION_RETENTION_DAYS): Promise<number> {
  const removed = await purgeOlderThan(days);
  logger.info({ removed, days }, 'Notification purge job finished');
  return removed;
}
