import { SESSION_TTL_MS, SESSION_TTL_SECONDS, SessionModel } from './session.model.js';
import { blockToken } from '../../infra/redis/tokenBlocklist.js';
import { AppError, ErrorCodes } from '../../shared/http/errors.js';
import { logger } from '../../shared/logger/logger.js';

const TOKEN_TTL_SECONDS = SESSION_TTL_SECONDS;

export interface CreateSessionParams {
  userId: string;
  jti: string;
  ip?: string;
  userAgent?: string;
  expiresAt?: Date;
}

/**
 * Persists a new session record after a successful login or signup.
 * Errors are silently swallowed so that a session-store failure never blocks
 * the auth response.
 */
export async function createSession(params: CreateSessionParams): Promise<void> {
  try {
    const now = new Date();
    await SessionModel.create({
      userId: params.userId,
      jti: params.jti,
      ip: params.ip,
      userAgent: params.userAgent,
      lastUsedAt: now,
      expiresAt: params.expiresAt ?? new Date(now.getTime() + SESSION_TTL_MS),
    });
  } catch (err) {
    // Non-fatal: session tracking is a side-effect. Log in production but
    // never let a DB write failure prevent the user from receiving their token.
    const message = err instanceof Error ? err.message : String(err);
    logger.warn({ err, message }, '[session] Failed to persist session record');
  }
}

/**
 * Updates `lastUsedAt` and slides `expiresAt` forward when a session is refreshed.
 */
export async function touchSession(jti: string, now: Date = new Date()): Promise<void> {
  await SessionModel.updateOne(
    { jti },
    { $set: { lastUsedAt: now, expiresAt: new Date(now.getTime() + SESSION_TTL_MS) } }
  );
}

/**
 * Returns all active (non-expired) session records for a given user, ordered newest first.
 */
export async function listSessions(userId: string) {
  return SessionModel.find({
    userId,
    $or: [{ expiresAt: { $gt: new Date() } }, { expiresAt: { $exists: false } }],
  })
    .sort({ createdAt: -1 })
    .select('-__v')
    .lean();
}

/**
 * Revokes a session by JTI: blocklists the token in Redis and deletes the session record.
 * Only the owner of the session may revoke it (cross-user → 403).
 *
 * @param requestingUserId - The authenticated user requesting the revocation.
 * @param jti              - The JTI of the session to revoke.
 * @throws {AppError} 404 when no session with that JTI exists.
 * @throws {AppError} 403 when the session belongs to a different user.
 */
export async function revokeSession(requestingUserId: string, jti: string): Promise<void> {
  const session = await SessionModel.findOne({ jti });

  if (!session) {
    throw new AppError(404, 'Session not found', ErrorCodes.NOT_FOUND);
  }

  if (session.userId.toString() !== requestingUserId) {
    throw new AppError(403, "Cannot revoke another user's session", ErrorCodes.FORBIDDEN);
  }

  // Blocklist the token in Redis so requireAuth rejects it immediately.
  await blockToken(jti, TOKEN_TTL_SECONDS);

  await SessionModel.deleteOne({ jti });
}
