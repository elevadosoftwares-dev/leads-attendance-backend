import type http from 'node:http';
import { Server } from 'socket.io';
import { env } from './config/env';
import { resolveAccessToken } from './middleware/auth';
import { isAdminRole } from './modules/auth/auth.types';
import { getLiveRow, getOverview } from './modules/admin/admin.service';
import { homeOfficesOf, scopeOf } from './modules/offices/office-scope';
import { ALL_OFFICES_ROOM, attachAdminNamespace, officeRoom, userRoom } from './services/realtime.service';
import { logger } from './utils/logger';

/**
 * Socket.IO server for the live admin dashboard. Clients connect to the `/admin` namespace with
 * `auth: { token: <accessToken> }`; only ADMIN tokens are accepted.
 */
export function createSocketServer(server: http.Server): Server {
  const io = new Server(server, {
    cors: { origin: env.CORS_ORIGINS.length > 0 ? env.CORS_ORIGINS : false },
    serveClient: false,
  });

  const adminNs = io.of('/admin');
  adminNs.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth?.token;
      if (typeof token !== 'string' || token === '') throw new Error('UNAUTHORIZED');
      const user = await resolveAccessToken(token);
      if (!isAdminRole(user.role)) return next(new Error('FORBIDDEN'));
      socket.data.user = user;
      next();
    } catch (err) {
      const code = (err as { code?: string }).code ?? 'UNAUTHORIZED';
      next(new Error(code));
    }
  });
  adminNs.use(async (socket, next) => {
    // Join the office rooms before any event can arrive, so no update is missed or leaked.
    try {
      const user = socket.data.user;
      const { officeIds } = await scopeOf(user);
      await socket.join([
        userRoom(user.id), // lets the server disconnect an admin who is removed or demoted
        ...(officeIds === null ? [ALL_OFFICES_ROOM] : officeIds.map(officeRoom)),
      ]);
      next();
    } catch (err) {
      logger.error({ err }, 'Could not resolve admin office scope');
      next(new Error('UNAVAILABLE'));
    }
  });
  adminNs.on('connection', (socket) => {
    logger.debug({ userId: socket.data.user?.id }, 'Admin dashboard connected');
  });

  attachAdminNamespace(adminNs, {
    liveRow: getLiveRow,
    overview: () => getOverview(),
    officesOfUsers: homeOfficesOf,
  });
  return io;
}
