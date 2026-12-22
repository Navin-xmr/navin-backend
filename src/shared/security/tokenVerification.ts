import jwt from 'jsonwebtoken';
import { env } from '../../env.js';
import { AppError } from '../http/errors.js';
import type { OrganizationType } from '../constants/index.js';

export interface TokenPayload {
  userId: string;
  role: string;
  persona?: 'company' | 'customer';
  organizationId?: string;
  organizationType?: OrganizationType;
  jti: string;
}

/**
 * Verifies a JWT and returns its payload.
 * @param {string} token - JWT string to verify.
 * @returns {TokenPayload} Verified token payload.
 * @throws {AppError} When the token is invalid or has expired.
 */
export function verifyToken(token: string): TokenPayload {
  try {
    return jwt.verify(token, env.JWT_SECRET) as TokenPayload;
  } catch {
    throw new AppError(401, 'Invalid or expired token', 'UNAUTHORIZED');
  }
}
