import type { Socket } from 'socket.io';
import { verifyToken, type TokenPayload } from '../../modules/auth/auth.service.js';
import { isTokenBlocked } from '../../infra/redis/tokenBlocklist.js';
import { logger } from '../logger/logger.js';

declare module 'socket.io' {
  interface Socket {
    user?: TokenPayload;
  }
}

export async function socketAuth(socket: Socket, next: (err?: Error) => void): Promise<void> {
  const token = socket.handshake.auth?.token as string | undefined;

  if (!token) {
    next(new Error('UNAUTHORIZED: Missing token'));
    return;
  }

  let payload: TokenPayload;
  try {
    payload = verifyToken(token);
  } catch {
    next(new Error('UNAUTHORIZED: Invalid or expired token'));
    return;
  }

  if (typeof payload.jti !== 'string' || payload.jti.trim().length === 0) {
    next(new Error('UNAUTHORIZED: Missing token identifier'));
    return;
  }

  let blocked: boolean;
  try {
    blocked = await isTokenBlocked(payload.jti);
  } catch (err) {
    logger.error({ err }, 'Failed to check token blocklist during socket handshake');
    next(new Error('UNAUTHORIZED: Unable to verify token status'));
    return;
  }

  if (blocked) {
    next(new Error('UNAUTHORIZED: Token has been revoked'));
    return;
  }

  socket.user = payload;
  next();
}
