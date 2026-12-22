import bcrypt from 'bcrypt';
import { randomBytes } from 'crypto';
import { AppError } from '../../shared/http/errors.js';
import {
  createUser,
  findUserByEmail,
  findUserById,
  findUsersByOrganizationId,
} from './users.repo.js';
import { UserModel } from './users.model.js';
import jwt from 'jsonwebtoken';
import { env } from '../../env.js';
import { config } from '../../config/index.js';
import { UserRole } from '../../shared/constants/index.js';
import { sendEmail, invitationEmailHtml } from '../../services/email.service.js';
import { logger } from '../../shared/logger/logger.js';
import { auditLog } from '../../shared/utils/auditLog.js';
import { blockToken } from '../../infra/redis/tokenBlocklist.js';
import { verifyToken } from '../../shared/security/tokenVerification.js';
import { findOrganizationById, updateOrganization } from '../organizations/organizations.repo.js';
import { provisionCarrierRole } from '../../services/chain/rbac.service.js';

/**
 * Creates a new user account under the caller's organization.
 * Password-less — user must complete the invitation flow to authenticate.
 */
export async function registerUser(input: {
  email: string;
  name: string;
  role?: string;
  organizationId?: string;
}) {
  if (input.role === UserRole.SUPER_ADMIN) {
    throw new AppError(400, 'Cannot create SUPER_ADMIN users via this endpoint', 'INVALID_ROLE');
  }

  const existing = await findUserByEmail(input.email);
  if (existing) throw new AppError(409, 'Email already in use', 'EMAIL_TAKEN');

  // SECURITY: [Unauthorized Password Bypass] — This prevents authentication prior to invitation completion by setting a cryptographically random, high-entropy placeholder string as the bcrypt hash, which is impossible to guess or match.
  const lockedHash = await bcrypt.hash(randomBytes(32).toString('hex'), 10);

  return createUser({
    email: input.email,
    name: input.name,
    passwordHash: lockedHash,
    role: input.role ?? UserRole.VIEWER,
    organizationId: input.organizationId,
  });
}

/**
 * Creates a team member under the caller's organization.
 * @param {{email: string; name: string; role?: string; callerOrganizationId: string}} input - Team member details.
 * @returns {Promise<unknown>} Created team member user document.
 * @throws {AppError} When the email is already in use.
 */
export async function createTeamMember(input: {
  email: string;
  name: string;
  role?: string;
  walletAddress?: string;
  callerOrganizationId: string;
  actorUserId?: string;
}) {
  const existing = await findUserByEmail(input.email);
  if (existing) throw new AppError(409, 'Email already in use', 'EMAIL_TAKEN');

  // SECURITY: [Unauthorized Password Bypass] — This prevents authentication prior to invitation completion by setting a cryptographically random, high-entropy placeholder string as the bcrypt hash, which is impossible to guess or match.
  const lockedHash = await bcrypt.hash(randomBytes(32).toString('hex'), 10);
  const role = input.role || UserRole.VIEWER;

  // Force override organizationId from caller's JWT context
  const user = await createUser({
    email: input.email,
    name: input.name,
    passwordHash: lockedHash,
    role,
    organizationId: input.callerOrganizationId, // Override with caller's org
    walletAddress: input.walletAddress,
  });

  // #1042 — a DRIVER (carrier) with an on-chain address gets registered and
  // whitelisted for their organization's on-chain company, if it has one too.
  if (role === UserRole.DRIVER && input.walletAddress) {
    const organization = await findOrganizationById(input.callerOrganizationId);
    if (organization?.walletAddress) {
      await provisionCarrierRole({
        organizationId: input.callerOrganizationId,
        companyAddress: organization.walletAddress,
        carrierUserId: user._id.toString(),
        carrierAddress: input.walletAddress,
        actorUserId: input.actorUserId,
      });
    }
  }

  return user;
}

export interface ListOrganizationUsersResult {
  data: unknown[];
  total: number;
  hasMore: boolean;
  nextCursor: string | null;
  page?: number;
  limit?: number;
  /** true when offset (page) mode was used — affects meta shape in the controller */
  isOffsetMode: boolean;
}

/**
 * Lists users within an organization for an authorized role.
 * Supports cursor pagination (cursor/limit) and offset pagination (page/limit).
 * Optionally filters by search (name/email case-insensitive) and role.
 * @param input - Organization and filter scope.
 * @returns Paginated organization users.
 * @throws {AppError} When authorization or organization context is missing.
 */
export async function listOrganizationUsers(input: {
  organizationId?: string;
  role?: string;
  limit?: number;
  cursor?: string;
  page?: number;
  search?: string;
  filterRole?: string;
}): Promise<ListOrganizationUsersResult> {
  const allowedRoles = [UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER];

  if (!input.role || !allowedRoles.includes(input.role as UserRole)) {
    throw new AppError(403, 'Forbidden: insufficient role', 'FORBIDDEN');
  }

  if (!input.organizationId) {
    throw new AppError(403, 'Organization context is required', 'FORBIDDEN');
  }

  const result = await findUsersByOrganizationId(input.organizationId, {
    limit: input.limit,
    cursor: input.cursor,
    page: input.page,
    search: input.search,
    role: input.filterRole,
  });

  // Offset mode (page provided)
  if (input.page !== undefined) {
    return {
      data: result.data,
      total: result.total,
      hasMore: false,
      nextCursor: null,
      page: input.page,
      limit: input.limit ?? 20,
      isOffsetMode: true,
    };
  }

  // Cursor mode
  const cursorResult = result as import('./users.repo.js').UsersPage;
  return {
    data: cursorResult.data,
    total: cursorResult.total,
    hasMore: cursorResult.hasMore,
    nextCursor: cursorResult.nextCursor,
    isOffsetMode: false,
  };
}

/**
 * Soft deletes a user by setting deletedAt.
 * @param {string} id - User ObjectId.
 * @returns {Promise<unknown>} The deleted user document.
 * @throws {AppError} When the user is not found.
 */
export async function deleteUser(id: string) {
  const user = await UserModel.findByIdAndUpdate(id, { deletedAt: new Date() }, { new: true });
  if (!user) throw new AppError(404, 'User not found', 'USER_NOT_FOUND');
  return user;
}

const INVITE_EXPIRY_SECONDS = 48 * 60 * 60;

type InviteTokenPayload = {
  type: 'USER_INVITATION';
  email: string;
  role: string;
  organizationId: string;
  invitedBy: string;
};

/**
 * Generates an invitation link and signed token for onboarding a new user.
 * @param {{email: string; role: string; inviterUserId: string; inviterRole?: string; organizationId?: string}} input - Invitation generation details.
 * @returns {Promise<{token: string; inviteLink: string; expiresInSeconds: number}>} Invitation payload.
 * @throws {AppError} When authorization fails or email is already registered.
 */
export async function generateInvitationLink(input: {
  email: string;
  role: string;
  inviterUserId: string;
  inviterRole?: string;
  organizationId?: string;
}) {
  if (!input.organizationId) {
    throw new AppError(403, 'Organization context is required', 'FORBIDDEN');
  }

  if (!input.inviterRole) {
    throw new AppError(403, 'Forbidden: insufficient role', 'FORBIDDEN');
  }

  if (input.role === UserRole.SUPER_ADMIN) {
    throw new AppError(400, 'Cannot invite SUPER_ADMIN users', 'INVALID_ROLE');
  }

  const allowedByRole: Record<string, string[]> = {
    [UserRole.SUPER_ADMIN]: [
      UserRole.ADMIN,
      UserRole.MANAGER,
      UserRole.DRIVER,
      UserRole.VIEWER,
      UserRole.CUSTOMER,
    ],
    [UserRole.ADMIN]: [UserRole.MANAGER, UserRole.DRIVER, UserRole.VIEWER, UserRole.CUSTOMER],
  };

  const allowedTargetRoles = allowedByRole[input.inviterRole] ?? [];
  if (!allowedTargetRoles.includes(input.role)) {
    throw new AppError(403, 'Forbidden: insufficient role', 'FORBIDDEN');
  }

  const existing = await findUserByEmail(input.email);
  if (existing) {
    throw new AppError(409, 'Email already in use', 'EMAIL_TAKEN');
  }

  const tokenPayload: InviteTokenPayload = {
    type: 'USER_INVITATION',
    email: input.email,
    role: input.role,
    organizationId: input.organizationId,
    invitedBy: input.inviterUserId,
  };

  const token = jwt.sign(tokenPayload, env.JWT_SECRET, { expiresIn: INVITE_EXPIRY_SECONDS });
  const inviteLink = `${config.frontendUrl}/signup?token=${encodeURIComponent(token)}`;

  try {
    await sendEmail({
      to: input.email,
      subject: "You're Invited to Navin",
      html: invitationEmailHtml(inviteLink),
    });
  } catch (err) {
    logger.error({ err, email: input.email }, 'Failed to send invitation email');
  }

  auditLog({
    userId: input.inviterUserId,
    action: 'USER_INVITED',
    resourceId: input.inviterUserId,
    timestamp: new Date(),
    metadata: {
      invitedEmail: input.email,
      role: input.role,
      organizationId: input.organizationId,
    },
  });

  return { token, inviteLink, expiresInSeconds: INVITE_EXPIRY_SECONDS };
}

/**
 * Verifies an invitation JWT and returns token claims.
 * @param {string} token - Invitation JWT.
 * @returns {{email: string; role: string; organizationId: string; invitedBy: string | null; expiresAt: string | null}} Verified invitation payload.
 * @throws {AppError} When the token is invalid or expired.
 */
export function verifyInvitationToken(token: string) {
  let payload: jwt.JwtPayload;

  try {
    payload = jwt.verify(token, env.JWT_SECRET) as jwt.JwtPayload;
  } catch {
    throw new AppError(401, 'Invalid or expired invitation token', 'UNAUTHORIZED');
  }

  if (payload.type !== 'USER_INVITATION') {
    throw new AppError(401, 'Invalid invitation token', 'UNAUTHORIZED');
  }

  if (!payload.organizationId || !payload.email || !payload.role) {
    throw new AppError(401, 'Invalid invitation token payload', 'UNAUTHORIZED');
  }

  const expiresAt = payload.exp ? new Date(payload.exp * 1000).toISOString() : null;

  return {
    email: String(payload.email),
    role: String(payload.role),
    organizationId: String(payload.organizationId),
    invitedBy: payload.invitedBy ? String(payload.invitedBy) : null,
    expiresAt,
  };
}

/**
 * Accepts an invitation token and creates a new user account.
 * @param {{token: string; name: string; password: string}} input - Invitation acceptance payload.
 * @returns {Promise<unknown>} Created user document.
 * @throws {AppError} When the invitation is invalid or the email is already in use.
 */
export async function acceptInvitation(input: { token: string; name: string; password: string }) {
  const invitation = verifyInvitationToken(input.token);

  const existing = await findUserByEmail(invitation.email);
  if (existing) {
    throw new AppError(409, 'Email already in use', 'EMAIL_TAKEN');
  }

  // Hash the raw password in the service layer — the model has no pre-save hook.
  const passwordHash = await bcrypt.hash(input.password, 10);

  const user = await UserModel.create({
    email: invitation.email,
    name: input.name,
    passwordHash,
    role: invitation.role,
    organizationId: invitation.organizationId,
  });

  return user;
}

/**
 * Gets the current authenticated user's profile.
 * @param {string} userId - The ID of the current user.
 * @returns {Promise<unknown>} The user's profile (without passwordHash).
 * @throws {AppError} When the user is not found.
 */
export async function getCurrentUser(userId: string) {
  const user = await findUserById(userId);
  if (!user) {
    throw new AppError(404, 'User not found', 'USER_NOT_FOUND');
  }
  return user;
}

/**
 * Updates the current authenticated user's profile.
 * Updates name and/or email. If companyName is provided and the user is
 * ADMIN or SUPER_ADMIN, also updates the linked Organization's name.
 *
 * @param userId - The ID of the current user.
 * @param input - The update payload (fullName?, email?, companyName?).
 * @returns The updated user profile (without passwordHash).
 * @throws {AppError} 404 USER_NOT_FOUND — when the user no longer exists.
 * @throws {AppError} 403 FORBIDDEN — when a non-admin tries to update companyName.
 * @throws {AppError} 409 EMAIL_TAKEN — when the new email is already in use.
 */
export async function updateCurrentUser(
  userId: string,
  input: { fullName?: string; email?: string; companyName?: string }
) {
  const user = await UserModel.findById(userId);
  if (!user) {
    throw new AppError(404, 'User not found', 'USER_NOT_FOUND');
  }

  if (input.email && input.email !== user.email) {
    const existing = await findUserByEmail(input.email);
    if (existing) {
      throw new AppError(409, 'Email already in use', 'EMAIL_TAKEN');
    }
    user.email = input.email;
  }

  if (input.fullName !== undefined) {
    user.name = input.fullName;
  }

  if (input.companyName !== undefined) {
    const isAdmin = user.role === UserRole.ADMIN || user.role === UserRole.SUPER_ADMIN;
    if (!isAdmin) {
      throw new AppError(
        403,
        'Only ADMIN or SUPER_ADMIN can update the organization name',
        'FORBIDDEN'
      );
    }
    if (user.organizationId) {
      await updateOrganization(user.organizationId.toString(), { name: input.companyName });
    }
  }

  await user.save();
  return findUserById(userId);
}

/**
 * Soft-deletes the current authenticated user and blocklists their JWT.
 * Sets deletedAt on the user and adds the token's jti to the Redis blocklist
 * so subsequent requests with the same token are rejected.
 *
 * @param userId - The ID of the current user.
 * @param token - The current JWT string to blocklist.
 * @returns The deleted user profile (without passwordHash).
 * @throws {AppError} 404 USER_NOT_FOUND — when the user no longer exists.
 */
export async function deleteCurrentUser(userId: string, token: string) {
  const user = await UserModel.findByIdAndUpdate(userId, { deletedAt: new Date() }, { new: true });
  if (!user) {
    throw new AppError(404, 'User not found', 'USER_NOT_FOUND');
  }

  try {
    const payload = verifyToken(token) as { jti?: string; exp?: number };
    if (payload.jti) {
      const ttl = payload.exp ? payload.exp - Math.floor(Date.now() / 1000) : 7 * 24 * 60 * 60;
      if (ttl > 0) {
        await blockToken(payload.jti, ttl);
      }
    }
  } catch {
    // Token already invalid — nothing to blocklist
  }

  return user;
}
