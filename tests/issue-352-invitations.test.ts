import { jest, describe, it, expect, beforeEach, beforeAll } from '@jest/globals';
import jwt from 'jsonwebtoken';
import { createEmailServiceMock } from './helpers/mocks.js';
import type { sendEmail } from '../src/services/email.service.js';
import type { AuditLogParams } from '../src/shared/utils/auditLog.js';

// Mock data
type InvitationRecord = Record<string, unknown> & {
  email?: string;
  organizationId?: string;
  status?: string;
  tokenHash?: string;
  createdAt?: Date;
};

const invitations: InvitationRecord[] = [];
const users: Record<string, unknown>[] = [];
const organizations: Record<string, unknown>[] = [];

const mockSendEmail = jest.fn<typeof sendEmail>().mockResolvedValue(undefined);
const mockAuditLog = jest.fn<(params: AuditLogParams) => void>();

await jest.unstable_mockModule('../src/services/email.service.js', () =>
  createEmailServiceMock({ sendEmail: mockSendEmail })
);
await jest.unstable_mockModule('../src/shared/utils/auditLog.js', () => ({
  auditLog: mockAuditLog,
}));

await jest.unstable_mockModule('../src/modules/users/users.model.js', () => {
  const UserModel = {
    findById: (id: string) => Promise.resolve(users.find(u => u._id === id)),
    findOne: ({ email }: { email: string }) => {
      const match = users.find(u => u.email === email) ?? null;
      const query = Promise.resolve(match);
      (query as any).lean = () => Promise.resolve(match);
      return query;
    },
    create: jest.fn().mockImplementation(async (data) => {
      const created = {
        _id: `user-${Date.now()}`,
        ...data,
        toJSON: () => {
          const { passwordHash, ...rest } = created;
          return rest;
        },
      };
      users.push(created);
      return created;
    }),
  };

  const OrganizationModel = {
    findById: (id: string) => Promise.resolve(organizations.find(o => o._id === id)),
  };

  return { UserModel, OrganizationModel };
});

await jest.unstable_mockModule('../src/modules/invitations/invitations.model.js', () => {
  const InvitationStatus = {
    PENDING: 'PENDING',
    ACCEPTED: 'ACCEPTED',
    EXPIRED: 'EXPIRED',
    REVOKED: 'REVOKED',
  };

  const InvitationModel = {
    create: jest.fn().mockImplementation(async (data: Record<string, unknown>) => {
      const created = {
        _id: `inv-${Date.now()}`,
        ...data,
      };
      invitations.push(created);
      return created;
    }),
    findOne: (query: Record<string, unknown>) => {
      const match = invitations.find(inv => {
        if (query.email && inv.email !== query.email) return false;
        if (query.organizationId && inv.organizationId !== query.organizationId) return false;
        if (query.status && inv.status !== query.status) return false;
        if (query.tokenHash && inv.tokenHash !== query.tokenHash) return false;
        return true;
      });
      return Promise.resolve(match ?? null);
    },
    findById: (id: string) => Promise.resolve(invitations.find(inv => inv._id === id) ?? null),
    findByIdAndUpdate: jest
      .fn()
      .mockImplementation(async (id: string, updates: Record<string, unknown>) => {
        const inv = invitations.find(i => i._id === id);
        if (!inv) return null;
        Object.assign(inv, updates);
        return inv;
      }),
    findOneAndUpdate: jest
      .fn()
      .mockImplementation(async (query: Record<string, unknown>, updates: Record<string, unknown>) => {
      const inv = invitations.find(i => {
          if (query.tokenHash && i.tokenHash !== query.tokenHash) return false;
          return true;
        });
        if (!inv) return null;
        Object.assign(inv, updates);
        return inv;
      }),
    find: jest.fn().mockImplementation(async (query: Record<string, unknown>) => {
      return invitations
        .filter(inv => {
          if (query.organizationId && inv.organizationId !== query.organizationId) return false;
          if (query.status && inv.status !== query.status) return false;
          return true;
        })
        .sort((a, b) => new Date(b.createdAt ?? 0).getTime() - new Date(a.createdAt ?? 0).getTime())
        .slice(0, 21);
    }),
    countDocuments: jest.fn().mockImplementation(async (query: Record<string, unknown>) => {
      return invitations.filter(inv => {
        if (query.organizationId && inv.organizationId !== query.organizationId) return false;
        if (query.status && inv.status !== query.status) return false;
        return true;
      }).length;
    }),
  };

  InvitationModel.findOne = jest.fn(InvitationModel.findOne);
  InvitationModel.findById = jest.fn(InvitationModel.findById);
  InvitationModel.find = jest.fn(InvitationModel.find);
  InvitationModel.countDocuments = jest.fn(InvitationModel.countDocuments);

  return { InvitationModel, InvitationStatus };
});

const {
  createAndSendInvitation,
  resendInvitation,
  revokeInvitationById,
  getInvitationInfo,
  acceptInvitationWithPassword,
} = await import('../src/modules/invitations/invitations.service.js');
const { ErrorCodes } = await import('../src/shared/http/errors.js');
const { invitationArgs } = await import('./fixtures/factories.js');

describe('#352 - Persistent Invitations Model', () => {
  const jwtSecret = process.env.JWT_SECRET ?? 'test-secret-key-at-least-32-chars-long';

  beforeAll(() => {
    process.env.JWT_SECRET = jwtSecret;
    process.env.FRONTEND_URL = 'http://localhost:3000';
  });

  beforeEach(() => {
    invitations.length = 0;
    users.length = 0;
    organizations.push({
      _id: 'org-1',
      name: 'Test Org',
      type: 'ENTERPRISE',
    });
    users.push({
      _id: 'user-1',
      email: 'admin@test.com',
      name: 'Admin User',
      role: 'ADMIN',
      organizationId: 'org-1',
    });
    jest.clearAllMocks();
  });

  it('should create invitation and store in database (full invite → accept flow)', async () => {
    const token = await createAndSendInvitation(invitationArgs({ email: 'newuser@test.com', role: 'MANAGER' }));

    expect(token).toHaveProperty('id');
    expect(token).toHaveProperty('token');
    expect(token).toHaveProperty('expiresAt');
    expect(invitations).toHaveLength(1);

    const invitation = invitations[0] as Record<string, unknown>;
    expect(invitation.email).toBe('newuser@test.com');
    expect(invitation.role).toBe('MANAGER');
    expect(invitation.status).toBe('PENDING');
    expect(invitation.organizationId).toBe('org-1');

    // Accept invitation
    const accepted = await acceptInvitationWithPassword({
      token: token.token,
      name: 'New User',
      password: 'SecurePass123',
    });

    expect(accepted.user.email).toBe('newuser@test.com');
    expect(accepted.user.role).toBe('MANAGER');
    expect(users).toHaveLength(2); // admin + new user

    // Verify invitation marked as accepted
    const updatedInv = invitations[0] as Record<string, unknown>;
    expect(updatedInv.status).toBe('ACCEPTED');
  });

  it('should resend invitation with new token and update expiry', async () => {
    const initial = await createAndSendInvitation(invitationArgs({ email: 'user@test.com' }));

    const invId = initial.id;
    const initialToken = initial.token;
    const initialExpiry = initial.expiresAt;

    // Advance the clock deterministically so the re-signed token's iat/expiry differ
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    let resent: Awaited<ReturnType<typeof resendInvitation>>;
    try {
      jest.advanceTimersByTime(2_000);
      resent = await resendInvitation(invId as string, 'org-1');
    } finally {
      jest.useRealTimers();
    }

    expect(resent).toHaveProperty('token');
    expect(resent.token).not.toBe(initialToken);
    expect(new Date(resent.expiresAt).getTime()).toBeGreaterThan(
      new Date(initialExpiry).getTime()
    );
  });

  it('should revoke invitation preventing acceptance', async () => {
    const token = await createAndSendInvitation(invitationArgs({ email: 'revoke@test.com' }));

    // Revoke the invitation
    await revokeInvitationById(token.id as string, 'org-1');

    const inv = invitations[0] as Record<string, unknown>;
    expect(inv.status).toBe('REVOKED');

    await expect(
      acceptInvitationWithPassword({
        token: token.token,
        name: 'User',
        password: 'SecurePass123',
      })
    ).rejects.toMatchObject({ statusCode: 400, code: ErrorCodes.BAD_REQUEST });
  });

  it('should return 404 for invalid invitation token in info endpoint', async () => {
    const missingInvitationToken = jwt.sign(
      {
        type: 'COMPANY_INVITATION',
        invitationId: 'missing-invitation-id',
        email: 'nobody@test.com',
        role: 'VIEWER',
        organizationId: 'org-1',
      },
      jwtSecret,
      { expiresIn: '1h' }
    );

    await expect(getInvitationInfo(missingInvitationToken)).rejects.toMatchObject({
      statusCode: 404,
      code: ErrorCodes.NOT_FOUND,
    });
  });

  it('should prevent duplicate pending invitations for same email', async () => {
    await createAndSendInvitation(invitationArgs({ email: 'unique@test.com' }));

    await expect(
      createAndSendInvitation(invitationArgs({ email: 'unique@test.com', role: 'MANAGER' }))
    ).rejects.toMatchObject({ statusCode: 409, code: 'DUPLICATE_KEY' });
  });

  it('should store tokenHash uniquely for security', async () => {
    const inv1 = await createAndSendInvitation(invitationArgs({ email: 'hash1@test.com' }));

    const inv2 = await createAndSendInvitation(invitationArgs({ email: 'hash2@test.com' }));

    const stored1 = invitations[0] as Record<string, unknown>;
    const stored2 = invitations[1] as Record<string, unknown>;

    expect(stored1.tokenHash).not.toBe(stored2.tokenHash);
    expect(stored1.tokenHash).toBeDefined();
  });

  it('should track inviter and organization on invitation', async () => {
    await createAndSendInvitation(invitationArgs({ email: 'tracked@test.com' }));

    const inv = invitations[0] as Record<string, unknown>;
    expect(inv.invitedBy).toBe('user-1');
    expect(inv.organizationId).toBe('org-1');
  });

  it('should retrieve company name in invitation info', async () => {
    const token = await createAndSendInvitation(invitationArgs({ email: 'info@test.com' }));

    const info = await getInvitationInfo(token.token);
    expect(info.companyName).toBe('Test Org');
    expect(info.email).toBe('info@test.com');
    expect(info.role).toBe('VIEWER');
  });

  it('should expire invitation tokens after 48 hours', async () => {
    const token = await createAndSendInvitation(invitationArgs({ email: 'expire@test.com' }));

    // Manually expire the invitation in database
    const inv = invitations[0] as Record<string, unknown>;
    inv.expiresAt = new Date(Date.now() - 1000); // Past date

    await expect(getInvitationInfo(token.token)).rejects.toMatchObject({
      statusCode: 400,
      code: ErrorCodes.BAD_REQUEST,
    });
  });

  it('should enforce role-based invitation permissions', async () => {
    // ADMIN cannot invite ADMIN (allowedByRole check → 403 FORBIDDEN)
    await expect(
      createAndSendInvitation(invitationArgs({ email: 'another-admin@test.com', role: 'ADMIN' }))
    ).rejects.toMatchObject({ statusCode: 403, code: ErrorCodes.FORBIDDEN });
  });

  it('should write a USER_INVITED audit log on success', async () => {
    await createAndSendInvitation(invitationArgs({ email: 'audit@test.com', role: 'MANAGER' }));

    expect(mockAuditLog).toHaveBeenCalledTimes(1);
    expect(mockAuditLog).toHaveBeenCalledWith({
      userId: 'user-1',
      action: 'USER_INVITED',
      resourceId: 'user-1',
      timestamp: expect.any(Date),
      metadata: { invitedEmail: 'audit@test.com', role: 'MANAGER', organizationId: 'org-1' },
    });
  });

  it('should not audit or email a rejected invitation', async () => {
    await expect(
      createAndSendInvitation(invitationArgs({ email: 'another-admin@test.com', role: 'ADMIN' }))
    ).rejects.toMatchObject({ statusCode: 403, code: ErrorCodes.FORBIDDEN });

    expect(mockAuditLog).not.toHaveBeenCalled();
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('should reject missing organization context without persisting or emailing', async () => {
    await expect(
      createAndSendInvitation(invitationArgs({ email: 'no-org@test.com', organizationId: '' }))
    ).rejects.toMatchObject({ statusCode: 403, code: ErrorCodes.FORBIDDEN });

    expect(invitations).toHaveLength(0);
    expect(mockSendEmail).not.toHaveBeenCalled();
    expect(mockAuditLog).not.toHaveBeenCalled();
  });

  it('should reject SUPER_ADMIN invitations', async () => {
    await expect(
      createAndSendInvitation(invitationArgs({ email: 'root@test.com', role: 'SUPER_ADMIN' }))
    ).rejects.toMatchObject({ statusCode: 400, code: 'INVALID_ROLE' });

    expect(invitations).toHaveLength(0);
    expect(mockSendEmail).not.toHaveBeenCalled();
    expect(mockAuditLog).not.toHaveBeenCalled();
  });

  it('should reject an email that already belongs to a user', async () => {
    await expect(
      createAndSendInvitation(invitationArgs({ email: 'admin@test.com' }))
    ).rejects.toMatchObject({ statusCode: 409, code: 'EMAIL_TAKEN' });

    expect(invitations).toHaveLength(0);
    expect(mockSendEmail).not.toHaveBeenCalled();
    expect(mockAuditLog).not.toHaveBeenCalled();
  });

  it('should email the invitee a link containing the invitation token', async () => {
    const result = await createAndSendInvitation(invitationArgs({ email: 'link@test.com' }));

    expect(mockSendEmail).toHaveBeenCalledTimes(1);
    const [email] = mockSendEmail.mock.calls[0];
    expect(email.to).toBe('link@test.com');
    expect(email.html).toContain(
      `/invitations/accept?token=${encodeURIComponent(result.token)}`
    );
  });

  it('should mark an expired invitation EXPIRED on acceptance without creating a user', async () => {
    const result = await createAndSendInvitation(invitationArgs({ email: 'late@test.com' }));
    invitations[0].expiresAt = new Date(Date.now() - 1000);

    await expect(
      acceptInvitationWithPassword({
        token: result.token,
        name: 'Late User',
        password: 'SecurePass123',
      })
    ).rejects.toMatchObject({ statusCode: 400, code: ErrorCodes.BAD_REQUEST });

    expect(invitations[0].status).toBe('EXPIRED');
    expect(users).toHaveLength(1);
  });

  it('should reject accepting the same invitation twice', async () => {
    const result = await createAndSendInvitation(invitationArgs({ email: 'twice@test.com' }));
    const body = { token: result.token, name: 'Once Only', password: 'SecurePass123' };

    await acceptInvitationWithPassword(body);

    await expect(acceptInvitationWithPassword(body)).rejects.toMatchObject({
      statusCode: 400,
      code: ErrorCodes.BAD_REQUEST,
    });
    expect(users).toHaveLength(2);
  });

  it('should reject expired and malformed tokens with 401', async () => {
    const expiredToken = jwt.sign(
      {
        type: 'COMPANY_INVITATION',
        invitationId: 'any-invitation-id',
        email: 'old@test.com',
        role: 'VIEWER',
        organizationId: 'org-1',
        exp: Math.floor(Date.now() / 1000) - 60,
      },
      jwtSecret
    );

    for (const token of [expiredToken, 'not-a-token']) {
      const expected = { statusCode: 401, code: ErrorCodes.UNAUTHORIZED };
      await expect(getInvitationInfo(token)).rejects.toMatchObject(expected);
      await expect(
        acceptInvitationWithPassword({ token, name: 'X', password: 'SecurePass123' })
      ).rejects.toMatchObject(expected);
    }
    expect(users).toHaveLength(1);
  });

  it('should reject a retired USER_INVITATION token with 400', async () => {
    const legacyToken = jwt.sign(
      {
        type: 'USER_INVITATION',
        email: 'legacy@test.com',
        role: 'VIEWER',
        organizationId: 'org-1',
        invitedBy: 'user-1',
      },
      jwtSecret,
      { expiresIn: '1h' }
    );
    const expected = { statusCode: 400, code: ErrorCodes.BAD_REQUEST };

    await expect(getInvitationInfo(legacyToken)).rejects.toMatchObject(expected);
    await expect(
      acceptInvitationWithPassword({ token: legacyToken, name: 'X', password: 'SecurePass123' })
    ).rejects.toMatchObject(expected);
    expect(users).toHaveLength(1);
  });
});
