import type { Namespace } from 'socket.io';
import { logger } from '../utils/logger';

/**
 * Pushes live updates to the `/admin` Socket.IO namespace.
 * Every emit is fire-and-forget: it never throws into, or delays, the request that triggered it.
 * Until `attachAdminNamespace` runs (e.g. in tests) every call is a no-op.
 *
 * Admins only hear about the offices they manage: each socket joins `office:<id>` for every office in its scope,
 * or `offices:all` for the super admin. Attendance and task events go to the rooms of the offices involved.
 * `overview:updated` carries the company-wide overview, so only `offices:all` gets it; the other sockets get
 * `overview:changed` (no payload) and refetch their own scoped overview.
 */
let adminNs: Namespace | null = null;

export interface RealtimeBuilders {
  liveRow(userId: number): Promise<unknown | null>;
  overview(): Promise<unknown>;
  /** Home offices of these users. */
  officesOfUsers(userIds: number[]): Promise<number[]>;
}

type Ref = { id: number } | null | undefined;

interface LiveRowShape {
  office?: Ref;
  shiftOffice?: Ref;
}

interface TaskShape {
  assignees?: { id: number; role?: string }[];
}

let builders: RealtimeBuilders | null = null;

export const userRoom = (userId: number) => `user:${userId}`;
export const ALL_OFFICES_ROOM = 'offices:all';
export const officeRoom = (officeId: number) => `office:${officeId}`;

/** The super admin room plus the rooms of these offices. */
function roomsFor(officeIds: (number | undefined)[]): string[] {
  const rooms = new Set([ALL_OFFICES_ROOM]);
  for (const id of officeIds) if (id !== undefined) rooms.add(officeRoom(id));
  return [...rooms];
}

async function emitOverview(ns: Namespace, b: RealtimeBuilders): Promise<void> {
  ns.to(ALL_OFFICES_ROOM).emit('overview:updated', await b.overview());
  ns.except(ALL_OFFICES_ROOM).emit('overview:changed');
}

export function attachAdminNamespace(ns: Namespace, payloadBuilders: RealtimeBuilders): void {
  adminNs = ns;
  builders = payloadBuilders;
}

export function detachAdminNamespace(): void {
  adminNs = null;
  builders = null;
}

function run(label: string, fn: (ns: Namespace, b: RealtimeBuilders) => Promise<void>): void {
  const ns = adminNs;
  const b = builders;
  if (!ns || !b) return;
  fn(ns, b).catch((err: unknown) => logger.error({ err }, `Realtime emit failed: ${label}`));
}

export const realtime = {
  /** Emits `attendance:updated` for each user, then a fresh `overview:updated`. */
  attendanceChanged(...userIds: number[]): void {
    run('attendance', async (ns, b) => {
      for (const userId of userIds) {
        const row = (await b.liveRow(userId)) as LiveRowShape | null;
        if (row) ns.to(roomsFor([row.office?.id, row.shiftOffice?.id])).emit('attendance:updated', row);
      }
      await emitOverview(ns, b);
    });
  },

  /** Emits `user:pending` when someone signs up and is waiting for approval. */
  userPending(user: unknown): void {
    run('user:pending', async (ns) => {
      ns.emit('user:pending', user);
    });
  },

  /** Emits `leave:updated` with the Leave whenever one is requested, reviewed, cancelled or withdrawn. */
  leaveChanged(leave: unknown): void {
    run('leave', async (ns) => {
      ns.emit('leave:updated', leave);
    });
  },

  /** A holiday was added, moved or removed: today's figures may have changed. */
  holidaysChanged(): void {
    run('holidays', async (ns, b) => {
      await emitOverview(ns, b);
    });
  },

  /** Drops the dashboard connections of a user who lost admin access. */
  disconnectUser(userId: number): void {
    const ns = adminNs;
    if (ns) ns.in(userRoom(userId)).disconnectSockets(true);
  },

  /** Emits `task:updated` with TaskSummary + assignee for each task, then a fresh overview. */
  tasksChanged(tasks: unknown[]): void {
    run('tasks', async (ns, b) => {
      for (const task of tasks) {
        const assignees = (task as TaskShape).assignees ?? [];
        // Tasks given to admins are managed by the super admin only.
        const adminTask = assignees.some((a) => a.role !== undefined && a.role !== 'EMPLOYEE');
        const rooms = adminTask
          ? [ALL_OFFICES_ROOM]
          : roomsFor(await b.officesOfUsers(assignees.map((a) => a.id)));
        ns.to(rooms).emit('task:updated', task);
      }
      await emitOverview(ns, b);
    });
  },
};
