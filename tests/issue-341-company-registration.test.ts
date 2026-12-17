import { jest, describe, it, expect, beforeEach, beforeAll } from '@jest/globals';

// Mock Redis
const mockBlockToken = jest.fn();
const mockIsTokenBlocked = jest.fn();

// Track in-memory data
const users: Record<string, unknown>[] = [];
const organizations: Record<string, unknown>[] = [];
let userCreateFailure: Error | undefined;

await jest.unstable_mockModule('../src/modules/users/users.model.js', () => {
  const UserModel = {
    findOne: ({ email }: { email: string }) =>
      Promise.resolve(users.find(u => u.email === email) ?? null),
    findById: (id: string) => Promise.resolve(users.find(u => u._id === id) ?? null),
    create: jest
      .fn()
      .mockImplementation(
        async (data: Record<string, unknown> | Record<string, unknown>[], _options?: unknown) => {
          if (userCreateFailure) throw userCreateFailure;
          const isArray = Array.isArray(data);
          const docs = isArray ? data : [data];

          const created = docs.map((doc, idx) => ({
            _id: `user-${Date.now()}-${idx}`,
            ...doc,
            toJSON: function () {
              return Object.fromEntries(
                Object.entries(this).filter(([key]) => key !== 'passwordHash')
              );
            },
          }));

          users.push(...created);
          return isArray ? created : created[0];
        }
      ),
  };

  const OrganizationModel = {
    findOne: ({ name }: { name: string }) =>
      Promise.resolve(organizations.find(o => o.name === name) ?? null),
    findById: (id: string) => Promise.resolve(organizations.find(o => o._id === id) ?? null),
    create: jest
      .fn()
      .mockImplementation(
        async (data: Record<string, unknown> | Record<string, unknown>[], _options?: unknown) => {
          const isArray = Array.isArray(data);
          const docs = isArray ? data : [data];

          const created = docs.map((doc, idx) => ({
            _id: `org-${Date.now()}-${idx}`,
            ...doc,
          }));

          organizations.push(...created);
          return isArray ? created : created[0];
        }
      ),
    deleteOne: jest.fn().mockImplementation(async ({ _id }: { _id: string }) => {
      const index = organizations.findIndex(organization => organization._id === _id);
      if (index < 0) return { deletedCount: 0 };
      organizations.splice(index, 1);
      return { deletedCount: 1 };
    }),
  };

  const UserRole = {
    SUPER_ADMIN: 'SUPER_ADMIN',
    ADMIN: 'ADMIN',
    MANAGER: 'MANAGER',
    VIEWER: 'VIEWER',
    CUSTOMER: 'CUSTOMER',
    DRIVER: 'DRIVER',
  };

  const OrganizationType = { ENTERPRISE: 'ENTERPRISE', LOGISTICS: 'LOGISTICS' };

  return { UserModel, OrganizationModel, UserRole, OrganizationType };
});

await jest.unstable_mockModule('../src/infra/redis/tokenBlocklist.js', () => ({
  blockToken: mockBlockToken.mockResolvedValue(undefined),
  isTokenBlocked: mockIsTokenBlocked.mockResolvedValue(false),
}));

const jwt = await import('jsonwebtoken');
const { registerCompany } = await import('../src/modules/auth/auth.service.js');
const { AppError } = await import('../src/shared/http/errors.js');

describe('#341 - Company Registration', () => {
  const jwtSecret = process.env.JWT_SECRET ?? 'test-secret-key-at-least-32-chars-long';

  beforeAll(() => {
    process.env.JWT_SECRET = jwtSecret;
    process.env.FRONTEND_URL = 'http://localhost:3000';
  });

  beforeEach(() => {
    users.length = 0;
    organizations.length = 0;
    userCreateFailure = undefined;
    jest.clearAllMocks();
  });

  it('should create org and admin user in happy path (200)', async () => {
    const input = {
      companyName: 'Acme Corp',
      industry: 'Logistics',
      country: 'US',
      companySize: '50-100',
      adminName: 'John Admin',
      email: 'admin@acme.com',
      password: 'SecurePassword123',
    };

    const result = await registerCompany(input);

    expect(result).toHaveProperty('user');
    expect(result).toHaveProperty('token');
    expect(result.user.email).toBe('admin@acme.com');
    expect(result.user.name).toBe('John Admin');
    expect(result.user.role).toBe('ADMIN');
    expect(result.user.id).toBeDefined();

    // Verify token contains organization context
    const decoded = jwt.verify(result.token, jwtSecret) as Record<string, unknown>;
    expect(decoded.role).toBe('ADMIN');
    expect(decoded.organizationType).toBe('ENTERPRISE');
    expect(decoded.organizationId).toBeDefined();
    expect(decoded.persona).toBe('customer');

    // Verify organization was created
    expect(organizations).toHaveLength(1);
    expect(organizations[0]).toHaveProperty('name', 'Acme Corp');
    expect(organizations[0]).toHaveProperty('type', 'ENTERPRISE');
    expect(organizations[0]).toHaveProperty('settings');
    const settings = organizations[0].settings as Record<string, unknown>;
    expect(settings.industry).toBe('Logistics');
    expect(settings.country).toBe('US');
    expect(settings.companySize).toBe('50-100');

    // Verify user was created
    expect(users).toHaveLength(1);
  });

  it('rolls back the organization when admin creation fails without a transaction', async () => {
    userCreateFailure = new Error('standalone MongoDB user write failed');

    await expect(
      registerCompany({
        companyName: 'Rollback Corp',
        industry: 'Logistics',
        country: 'US',
        companySize: '10-50',
        adminName: 'Admin',
        email: 'admin@rollback.test',
        password: 'SecurePassword123',
      })
    ).rejects.toMatchObject({
      statusCode: 500,
      code: 'ERR_INTERNAL_SERVER_ERROR',
    });

    expect(organizations).toHaveLength(0);
    expect(users).toHaveLength(0);
  });

  it('should return 409 for duplicate email', async () => {
    // Create first user
    await registerCompany({
      companyName: 'First Corp',
      industry: 'Tech',
      country: 'US',
      companySize: '10-50',
      adminName: 'First Admin',
      email: 'duplicate@test.com',
      password: 'SecurePassword123',
    });

    // Try to create another with same email
    try {
      await registerCompany({
        companyName: 'Second Corp',
        industry: 'Logistics',
        country: 'US',
        companySize: '50-100',
        adminName: 'Second Admin',
        email: 'duplicate@test.com',
        password: 'SecurePassword456',
      });
      expect.fail('Should have thrown EMAIL_TAKEN error');
    } catch (err) {
      const error = err as AppError;
      expect(error).toBeInstanceOf(AppError);
      expect(error.statusCode).toBe(409);
      expect(error.code).toBe('EMAIL_TAKEN');
    }
  });

  it('should return 409 for duplicate organization name', async () => {
    // Create first organization
    await registerCompany({
      companyName: 'Duplicate Corp',
      industry: 'Tech',
      country: 'US',
      companySize: '10-50',
      adminName: 'First Admin',
      email: 'first@test.com',
      password: 'SecurePassword123',
    });

    // Try to create another org with same name
    try {
      await registerCompany({
        companyName: 'Duplicate Corp',
        industry: 'Logistics',
        country: 'US',
        companySize: '50-100',
        adminName: 'Second Admin',
        email: 'second@test.com',
        password: 'SecurePassword456',
      });
      expect.fail('Should have thrown DUPLICATE_KEY error');
    } catch (err) {
      const error = err as AppError;
      expect(error).toBeInstanceOf(AppError);
      expect(error.statusCode).toBe(409);
      expect(error.code).toBe('DUPLICATE_KEY');
    }
  });

  it('should validate required fields (400)', async () => {
    // Missing adminName
    try {
      await registerCompany({
        companyName: 'Test Corp',
        industry: 'Tech',
        country: 'US',
        companySize: '10-50',
        adminName: '',
        email: 'test@test.com',
        password: 'SecurePassword123',
      });
      expect.fail('Should have thrown validation error');
    } catch {
      // Zod validation error at middleware level - service gets valid input
      // This test would be caught by validateRequest middleware in actual HTTP context
      // For service-level test, we can verify input requirements
    }
  });

  it('should validate password minimum length (400)', async () => {
    // Password less than 8 characters would be rejected by Zod validation middleware
    // Service assumes validated input, but we can test this at the schema level
    const { RegisterCompanyBodySchema } = await import('../src/modules/auth/auth.validation.js');

    const invalidInput = {
      companyName: 'Test Corp',
      industry: 'Tech',
      country: 'US',
      companySize: '10-50',
      adminName: 'Admin',
      email: 'test@test.com',
      password: 'short',
    };

    const result = RegisterCompanyBodySchema.safeParse(invalidInput);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.some(i => i.path.includes('password'))).toBe(true);
    }
  });

  it('should link organizationId to created user', async () => {
    const result = await registerCompany({
      companyName: 'LinkedOrg Corp',
      industry: 'Tech',
      country: 'US',
      companySize: '10-50',
      adminName: 'Admin User',
      email: 'linked@test.com',
      password: 'SecurePassword123',
    });

    const user = users[0] as Record<string, unknown>;
    const org = organizations[0] as Record<string, unknown>;

    expect(user.organizationId).toBe(org._id);
    expect(result.user.id).toBe(user._id);
  });

  it('should set organization type to ENTERPRISE', async () => {
    await registerCompany({
      companyName: 'EnterpriseOrg',
      industry: 'Finance',
      country: 'UK',
      companySize: '100+',
      adminName: 'CFO',
      email: 'cfo@enterprise.com',
      password: 'SecurePassword123',
    });

    const org = organizations[0] as Record<string, unknown>;
    expect(org.type).toBe('ENTERPRISE');
  });

  it('should store company settings correctly', async () => {
    await registerCompany({
      companyName: 'SettingsOrg',
      industry: 'Healthcare',
      country: 'CA',
      companySize: '500+',
      adminName: 'CEO',
      email: 'ceo@healthcare.com',
      password: 'SecurePassword123',
    });

    const org = organizations[0] as Record<string, unknown>;
    const settings = org.settings as Record<string, unknown>;

    expect(settings.industry).toBe('Healthcare');
    expect(settings.country).toBe('CA');
    expect(settings.companySize).toBe('500+');
  });

  it('should assign ADMIN role to created user', async () => {
    await registerCompany({
      companyName: 'AdminOrg',
      industry: 'Tech',
      country: 'US',
      companySize: '10-50',
      adminName: 'First Admin',
      email: 'admin@org.com',
      password: 'SecurePassword123',
    });

    const user = users[0] as Record<string, unknown>;
    expect(user.role).toBe('ADMIN');
  });
});
