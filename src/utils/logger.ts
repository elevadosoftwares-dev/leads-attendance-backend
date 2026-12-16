import pino from 'pino';
import { env, isTest } from '../config/env';

/** pino-pretty is a dev dependency: a server that ran `npm prune --omit=dev` doesn't have it. */
function hasPrettyPrinter(): boolean {
  try {
    require.resolve('pino-pretty');
    return true;
  } catch {
    return false;
  }
}

export const logger = pino({
  level: isTest ? 'silent' : env.LOG_LEVEL,
  redact: {
    paths: [
      'req.headers.authorization',
      'req.body.password',
      'req.body.newPassword',
      'req.body.refreshToken',
      'req.body.token',
    ],
    remove: true,
  },
  transport:
    env.NODE_ENV === 'development' && hasPrettyPrinter()
      ? { target: 'pino-pretty', options: { translateTime: 'SYS:standard' } }
      : undefined,
});
