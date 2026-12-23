import { describe, expect, beforeAll, afterAll, it, jest } from '@jest/globals';
import request from 'supertest';
import { signToken } from './fixtures/factories.js';
import { createChainFactoryMock } from './helpers/mocks.js';
import { randomUUID } from 'crypto';
import mongoose from 'mongoose';
import type { Application } from 'express';
import { UserRole } from '../src/shared/constants/index.js';

// Mock dependencies
const mockUserFind = jest.fn();
const mockUserFindOne = jest.fn();
const mockUserCreate = jest.fn();
const mockUserFindById = jest.fn();
const mockShipmentFind = jest.fn();
const mockShipmentCreate = jest.fn();
const mockShipmentFindByIdAndUpdate = jest.fn();
const mockTelemetryFind = jest.fn();
const mockAnomalyFind = jest.fn();
const mockAnomalyFindByIdAndUpdate = jest.fn();
const mockAnalyticsAggregate = jest.fn();
const mockApiKeyFindOne = jest.fn();

// Setup mocks at top level before dynamic imports of routes
await jest.unstable_mockModule('../src/infra/redis/connection.js', () => ({
  getRedisClient: () => ({
    get: jest.fn(async () => null),
    set: jest.fn(async () => 'OK'),
    incr: jest.fn(async () => 1),
    decr: jest.fn(async () => 0),
    del: jest.fn(async () => 1),
    expire: jest.fn(async () => 1),
    pttl: jest.fn(async () => 1000),
    exists: jest.fn(async () => 0),
  }),
  getRedisConnection: () => ({
    get: jest.fn(async () => null),
    set: jest.fn(async () => 'OK'),
  }),
  disconnectRedis: jest.fn(async () => undefined),
}));

await jest.unstable_mockModule('../src/services/chain/factory.js', () => createChainFactoryMock());

await jest.unstable_mockModule('../src/infra/redis/tokenBlocklist.js', () => ({
  isTokenBlocked: jest.fn().mockResolvedValue(false),
  blockToken: jest.fn().mockResolvedValue(undefined),
}));

await jest.unstable_mockModule('../src/modules/telemetry/telemetry.service.js', () => ({
  getTelemetryService: jest.fn().mockResolvedValue({
    data: [],
    nextCursor: null,
    hasMore: false,
  }),
  createTelemetryRecord: jest.fn(),
  findActiveShipmentBySensorId: jest.fn(),
  updateTelemetryAnchor: jest.fn(),
  markTelemetryAnchorFailed: jest.fn(),
  bulkIngestTelemetry: jest.fn().mockResolvedValue([]),
  getTelemetryThresholds: jest
    .fn<any>()
    .mockReturnValue({ minBatteryLevel: 20, maxTemperature: 25, maxHumidity: 80 }),
}));

await jest.unstable_mockModule('../src/modules/anomaly/anomaly.service.js', () => ({
  getAnomaliesService: jest.fn().mockResolvedValue({
    data: [],
    nextCursor: null,
    hasMore: false,
  }),
  resolveAnomalyService: jest.fn<any>().mockResolvedValue({ _id: 'anomaly-1', status: 'RESOLVED' }),
  detectAnomaly: jest.fn().mockResolvedValue({ detected: false, anomalies: [] }),
  getAnomalyStatsService: jest.fn().mockResolvedValue({ total: 0, open: 0, resolved: 0 }),
}));

await jest.unstable_mockModule('../src/modules/shipments/shipments.service.js', () => ({
  DOCUMENT_UPLOAD_CONSTRAINTS: {
    mimeTypes: ['application/pdf', 'image/jpeg', 'image/png', 'image/webp'],
    maxSize: 10 * 1024 * 1024,
  },
  PHOTO_UPLOAD_CONSTRAINTS: {
    mimeTypes: ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'],
    maxSize: 5 * 1024 * 1024,
    maxPerShipment: 10,
  },
  getShipmentsService: jest.fn().mockResolvedValue({
    data: [],
    page: 1,
    limit: 20,
    total: 0,
  }),
  getShipmentByIdService: jest
    .fn<any>()
    .mockResolvedValue({ _id: 'shipment-1', status: 'IN_TRANSIT' }),
  getShipmentTimelineService: jest
    .fn<any>()
    .mockResolvedValue({ data: [], nextCursor: null, hasMore: false }),
  createShipmentService: jest.fn().mockResolvedValue({ _id: 'shipment-1' }),
  patchShipmentService: jest
    .fn<any>()
    .mockResolvedValue({ _id: 'shipment-1', status: 'IN_TRANSIT' }),
  updateShipmentStatusService: jest
    .fn<any>()
    .mockResolvedValue({ _id: 'shipment-1', status: 'IN_TRANSIT' }),
  uploadShipmentProofService: jest.fn().mockResolvedValue({ _id: 'shipment-1' }),
  uploadShipmentDocumentService: jest.fn().mockResolvedValue({ url: 'http://mock/doc' }),
  uploadShipmentPhotoService: jest.fn().mockResolvedValue({ url: 'http://mock/photo' }),
  createDisputeService: jest
    .fn<any>()
    .mockResolvedValue({ referenceNumber: 'DSP-000001', status: 'PENDING' }),
  deleteShipmentService: jest.fn().mockResolvedValue({ _id: 'shipment-1' }),
  bulkUpdateShipmentStatusService: jest.fn<any>().mockResolvedValue({ updated: 0, failed: [] }),
  getShipmentEtaService: jest
    .fn<any>()
    .mockResolvedValue({ estimatedArrival: null, reason: 'not in transit' }),
  exportShipmentsService: jest.fn().mockResolvedValue([]),
  shipmentsToCSV: jest.fn().mockReturnValue(''),
  findShipments: jest.fn().mockResolvedValue([]),
}));

await jest.unstable_mockModule('../src/infra/redis/queue.js', () => ({
  pushAlertJob: jest.fn().mockResolvedValue(undefined),
  pushStellarAnchorJob: jest.fn().mockResolvedValue(undefined),
  getTransactionQueue: jest.fn(),
  getRedisClient: jest.fn(),
}));

await jest.unstable_mockModule('../src/infra/socket/io.js', () => ({
  emitTelemetryUpdate: jest.fn(),
  emitPaymentStatusChange: jest.fn(),
  emitAnomalyDetected: jest.fn(),
  emitStatusUpdate: jest.fn(),
  initSocketIO: jest.fn(),
  getIO: jest.fn(),
  getActiveUsers: jest.fn().mockReturnValue(new Map()),
  closeSocketIO: jest.fn(async () => undefined),
}));

const mockGetPaymentsService = jest.fn().mockResolvedValue({
  data: [],
  total: 0,
  hasMore: false,
  nextCursor: null,
});
const mockGetPaymentByIdService = jest.fn().mockResolvedValue({ _id: 'payment-1' });
const mockUpdatePaymentStatusService = jest.fn().mockResolvedValue({ _id: 'payment-1' });
const mockDisputeSettlementService = jest.fn().mockResolvedValue({ _id: 'payment-1' });
const mockResolveSettlementDisputeService = jest.fn().mockResolvedValue({ _id: 'payment-1' });
const mockGetSettlementSummaryService = jest.fn().mockResolvedValue({
  totalReleased: 0,
  totalInEscrow: 0,
  totalPending: 0,
  sparkline: [],
  period: 'week',
});

await jest.unstable_mockModule('../src/modules/payments/payments.service.js', () => ({
  createPaymentService: jest.fn().mockResolvedValue({ _id: 'payment-1' }),
  getPaymentByIdService: mockGetPaymentByIdService,
  getPaymentsService: mockGetPaymentsService,
  updatePaymentStatusService: mockUpdatePaymentStatusService,
  disputeSettlementService: mockDisputeSettlementService,
  resolveSettlementDisputeService: mockResolveSettlementDisputeService,
}));

await jest.unstable_mockModule('../src/modules/payments/settlements.summary.service.js', () => ({
  getSettlementSummaryService: mockGetSettlementSummaryService,
}));

await jest.unstable_mockModule('../src/modules/users/users.model.js', () => ({
  UserModel: {
    find: mockUserFind,
    findOne: mockUserFindOne,
    create: mockUserCreate,
    findById: mockUserFindById,
  },
  UserRole: {
    SUPER_ADMIN: 'SUPER_ADMIN',
    ADMIN: 'ADMIN',
    MANAGER: 'MANAGER',
    VIEWER: 'VIEWER',
    CUSTOMER: 'CUSTOMER',
  },
  OrganizationType: {},
  OrganizationModel: {
    findById: jest.fn(),
  },
}));

await jest.unstable_mockModule('../src/modules/shipments/shipments.model.js', () => ({
  Shipment: {
    find: mockShipmentFind,
    create: mockShipmentCreate,
    findByIdAndUpdate: mockShipmentFindByIdAndUpdate,
    findById: jest.fn(),
  },
  ShipmentStatus: {
    CREATED: 'CREATED',
    IN_TRANSIT: 'IN_TRANSIT',
    DELIVERED: 'DELIVERED',
    CANCELLED: 'CANCELLED',
  },
}));

await jest.unstable_mockModule('../src/modules/telemetry/telemetry.model.js', () => ({
  Telemetry: {
    find: mockTelemetryFind,
  },
  TelemetryAnchorStatus: {},
}));

await jest.unstable_mockModule('../src/modules/anomaly/anomaly.model.js', () => ({
  Anomaly: {
    find: mockAnomalyFind,
    findByIdAndUpdate: mockAnomalyFindByIdAndUpdate,
  },
  AnomalySeverity: {
    LOW: 'LOW',
    MEDIUM: 'MEDIUM',
    HIGH: 'HIGH',
  },
  AnomalyStatus: {
    DETECTED: 'DETECTED',
    INVESTIGATING: 'INVESTIGATING',
    RESOLVED: 'RESOLVED',
  },
}));

await jest.unstable_mockModule('../src/modules/analytics/analytics.service.js', () => ({
  getAnalyticsPerformance: mockAnalyticsAggregate,
  getAnalyticsSummary: jest.fn().mockResolvedValue({
    totalShipments: 0,
    onTimeRate: 0,
    avgTransitDays: 0,
    disputeRate: 0,
    sparklines: [],
  }),
}));

await jest.unstable_mockModule('../src/modules/users/users.service.js', () => ({
  registerUser: jest.fn().mockResolvedValue({
    _id: 'user-new',
    email: 'newuser@test.com',
    name: 'New User',
  }),
  createTeamMember: jest.fn().mockResolvedValue({
    _id: 'user-team',
    email: 'team@test.com',
    name: 'Team User',
  }),
  listOrganizationUsers: jest.fn().mockResolvedValue({
    data: [],
    total: 0,
    hasMore: false,
    nextCursor: null,
  }),
  deleteUser: jest.fn().mockResolvedValue({ _id: 'user-deleted' }),
  getCurrentUser: jest.fn().mockResolvedValue({ _id: 'user-1', role: 'ADMIN' }),
}));

await jest.unstable_mockModule('../src/modules/invitations/invitations.service.js', () => ({
  createAndSendInvitation: jest.fn<any>().mockResolvedValue({ id: 'invitation-1' }),
  listOrganizationInvitations: jest
    .fn<any>()
    .mockResolvedValue({ data: [], total: 0, hasMore: false, nextCursor: null }),
  resendInvitation: jest.fn<any>().mockResolvedValue({ id: 'invitation-1' }),
  revokeInvitationById: jest.fn<any>().mockResolvedValue({ _id: 'invitation-1' }),
  getInvitationInfo: jest.fn<any>().mockResolvedValue({ email: 'invite@test.com' }),
  acceptInvitationWithPassword: jest.fn<any>().mockResolvedValue({ user: { id: 'user-accepted' } }),
}));

await jest.unstable_mockModule('../src/modules/webhooks/iot.service.js', () => ({
  processIotWebhook: jest
    .fn<any>()
    .mockResolvedValue({ _id: 'telemetry-1', shipmentId: 'shipment-1' }),
}));

await jest.unstable_mockModule('../src/modules/auth/apiKey.service.js', () => ({
  validateApiKey: mockApiKeyFindOne,
  generateApiKey: jest.fn(),
  revokeApiKey: jest.fn(),
  listApiKeys: jest.fn(),
}));

const { routeRoles: shipmentRoles } = await import('../src/modules/shipments/shipments.routes.js');
const { routeRoles: userRoles } = await import('../src/modules/users/users.routes.js');
const { routeRoles: analyticsRoles } = await import('../src/modules/analytics/analytics.routes.js');
const { routeRoles: anomalyRoles } = await import('../src/modules/anomaly/anomaly.routes.js');
const { routeRoles: paymentsRoles } = await import('../src/modules/payments/payments.routes.js');
const appModule = await import('../src/app.js');

// Role definitions for the matrix
const ROLES = [
  UserRole.SUPER_ADMIN,
  UserRole.ADMIN,
  UserRole.MANAGER,
  UserRole.VIEWER,
  UserRole.CUSTOMER,
] as const;

type Role = (typeof ROLES)[number] | UserRole.DRIVER;
const PAYMENT_ROLES = [...ROLES, UserRole.DRIVER] as const;

/**
 * RBAC_MATRIX is derived from the routeRoles exports of each route module —
 * single source of truth, zero drift from requireRole() (TODO G6).
 * Special sentinels: 'PUBLIC' = no auth required; 'API_KEY' = API-key auth.
 */
const RBAC_MATRIX: Record<string, Role[]> = {
  // Derived from route modules
  ...userRoles,
  ...shipmentRoles,
  ...analyticsRoles,
  ...anomalyRoles,
  ...paymentsRoles,

  // Telemetry GET has no requireRole — all authenticated roles may access.
  'GET /api/telemetry': [
    UserRole.SUPER_ADMIN,
    UserRole.ADMIN,
    UserRole.MANAGER,
    UserRole.VIEWER,
    UserRole.CUSTOMER,
  ],

  // Health - public
  'GET /api/health': ['PUBLIC' as Role],

  // Webhooks - IoT webhook uses API key, not user auth
  'POST /api/webhooks/iot': ['API_KEY' as Role],
};

const PAYMENT_ROUTE_CASES = [
  {
    key: 'GET /api/payments',
    method: 'GET',
    paths: ['/api/payments', '/api/settlements'],
  },
  {
    key: 'GET /api/payments/summary',
    method: 'GET',
    paths: ['/api/payments/summary', '/api/settlements/summary'],
  },
  {
    key: 'GET /api/payments/:id',
    method: 'GET',
    paths: ['/api/payments/rbac-payment-id', '/api/settlements/rbac-payment-id'],
  },
  {
    key: 'PATCH /api/payments/:id/status',
    method: 'PATCH',
    paths: ['/api/payments/rbac-payment-id/status', '/api/settlements/rbac-payment-id/status'],
    body: { status: 'Pending' },
  },
  {
    key: 'POST /api/payments/:id/dispute',
    method: 'POST',
    paths: ['/api/payments/rbac-payment-id/dispute', '/api/settlements/rbac-payment-id/dispute'],
    body: { reason: 'role matrix' },
  },
  {
    key: 'POST /api/payments/:id/dispute/resolve',
    method: 'POST',
    paths: [
      '/api/payments/rbac-payment-id/dispute/resolve',
      '/api/settlements/rbac-payment-id/dispute/resolve',
    ],
    body: { outcome: 'resolved' },
  },
] as const;

describe('RBAC Matrix Integration Tests', () => {
  let app: Application;
  let testUserIds: Record<Role, string>;
  let testOrganizationId: string;

  beforeAll(async () => {
    testOrganizationId = new mongoose.Types.ObjectId().toString();
    testUserIds = {} as Record<Role, string>;

    // Create test users for each role
    for (const role of [...ROLES, UserRole.DRIVER]) {
      const userId = new mongoose.Types.ObjectId().toString();
      testUserIds[role] = userId;
    }

    // Build the app
    app = appModule.buildApp();

    // Setup default mock responses
    (mockUserFind as any).mockReturnValue({
      limit: jest.fn().mockResolvedValue([]),
      skip: jest.fn().mockResolvedValue([]),
      sort: jest.fn().mockReturnValue({
        limit: jest.fn().mockResolvedValue([]),
        skip: jest.fn().mockResolvedValue([]),
      }),
    });

    (mockShipmentFind as any).mockReturnValue({
      limit: jest.fn().mockResolvedValue([]),
      skip: jest.fn().mockResolvedValue([]),
      sort: jest.fn().mockReturnValue({
        limit: jest.fn().mockResolvedValue([]),
        skip: jest.fn().mockResolvedValue([]),
      }),
    });

    (mockTelemetryFind as any).mockReturnValue({
      limit: jest.fn().mockResolvedValue([]),
      skip: jest.fn().mockResolvedValue([]),
    });

    (mockAnomalyFind as any).mockReturnValue({
      limit: jest.fn().mockResolvedValue([]),
      skip: jest.fn().mockResolvedValue([]),
    });

    (mockAnalyticsAggregate as any).mockResolvedValue({
      startDate: '2026-01-01T00:00:00.000Z',
      endDate: '2026-01-31T23:59:59.999Z',
      shipmentsByStatus: [],
      averageDeliveryTimeByLogisticsId: [],
      totalDelayedShipments: 0,
    });
    (mockApiKeyFindOne as any).mockResolvedValue({ isValid: true });
  }, 60_000);

  afterAll(async () => {
    jest.clearAllMocks();
    try {
      const { disconnectRedis } = await import('../src/infra/redis/connection.js');
      await disconnectRedis();
    } catch {
      // Ignore
    }
  });

  /**
   * Generate a valid JWT token for a specific role
   */
  function generateToken(role: Role): string {
    const payload = {
      userId: testUserIds[role],
      role,
      organizationId: testOrganizationId,
      jti: randomUUID(),
    };
    return signToken(payload, { expiresIn: '1h' });
  }

  describe('Role-Based Access Control Matrix', () => {
    // Test POST /api/users (admin-only user creation)
    describe('POST /api/users', () => {
      for (const role of ROLES) {
        const allowedRoles = RBAC_MATRIX['POST /api/users'];
        const shouldAllow = allowedRoles.includes(role);

        it(`${role} ${shouldAllow ? 'should access' : 'should NOT access'} POST /api/users`, async () => {
          const token = generateToken(role);

          const res = await request(app)
            .post('/api/users')
            .set('Authorization', `Bearer ${token}`)
            .send({ email: 'newuser@test.com', name: 'New User' });

          if (shouldAllow) {
            expect(res.status).toBe(201);
          } else {
            expect(res.status).toBe(403);
          }
        });
      }

      it('should reject unauthenticated requests with 401', async () => {
        const res = await request(app)
          .post('/api/users')
          .send({ email: 'newuser@test.com', name: 'New User' });

        expect(res.status).toBe(401);
      });
    });

    // Test POST /api/shipments (create)
    describe('POST /api/shipments', () => {
      for (const role of ROLES) {
        const allowedRoles = RBAC_MATRIX['POST /api/shipments'];
        const shouldAllow = allowedRoles.includes(role);

        it(`${role} ${shouldAllow ? 'should access' : 'should NOT access'} POST /api/shipments`, async () => {
          const token = generateToken(role);

          const res = await request(app)
            .post('/api/shipments')
            .set('Authorization', `Bearer ${token}`)
            .send({
              origin: 'Origin Address',
              destination: 'Dest Address',
              enterpriseId: testOrganizationId,
              logisticsId: testOrganizationId,
            });

          if (shouldAllow) {
            expect(res.status).toBe(201);
          } else {
            expect(res.status).toBe(403);
          }
        });
      }
    });

    // Test PATCH /api/shipments/:id (update)
    describe('PATCH /api/shipments/:id', () => {
      const shipmentId = new mongoose.Types.ObjectId().toString();

      for (const role of ROLES) {
        const allowedRoles = RBAC_MATRIX['PATCH /api/shipments/:id'];
        const shouldAllow = allowedRoles.includes(role);

        it(`${role} ${shouldAllow ? 'should access' : 'should NOT access'} PATCH /api/shipments/:id`, async () => {
          const token = generateToken(role);

          const res = await request(app)
            .patch(`/api/shipments/${shipmentId}`)
            .set('Authorization', `Bearer ${token}`)
            .send({ offChainMetadata: { note: 'updated' } });

          if (shouldAllow) {
            expect(res.status).toBe(200);
          } else {
            expect(res.status).toBe(403);
          }
        });
      }
    });

    // Test GET /api/analytics/performance
    describe('GET /api/analytics/performance', () => {
      for (const role of ROLES) {
        const allowedRoles = RBAC_MATRIX['GET /api/analytics/performance'];
        const shouldAllow = allowedRoles.includes(role);

        it(`${role} ${shouldAllow ? 'should access' : 'should NOT access'} GET /api/analytics/performance`, async () => {
          const token = generateToken(role);

          const res = await request(app)
            .get('/api/analytics/performance')
            .query({ startDate: '2026-01-01T00:00:00.000Z', endDate: '2026-01-31T23:59:59.999Z' })
            .set('Authorization', `Bearer ${token}`);

          if (shouldAllow) {
            expect(res.status).toBe(200);
          } else {
            expect(res.status).toBe(403);
          }
        });
      }
    });

    // Test GET /api/anomalies
    describe('GET /api/anomalies', () => {
      for (const role of ROLES) {
        const allowedRoles = RBAC_MATRIX['GET /api/anomalies'];
        const shouldAllow = allowedRoles.includes(role);

        it(`${role} ${shouldAllow ? 'should access' : 'should NOT access'} GET /api/anomalies`, async () => {
          const token = generateToken(role);

          const res = await request(app)
            .get('/api/anomalies')
            .set('Authorization', `Bearer ${token}`);

          if (shouldAllow) {
            expect(res.status).toBe(200);
          } else {
            expect(res.status).toBe(403);
          }
        });
      }
    });

    // Test PATCH /api/anomalies/:id/resolve (update anomaly)
    describe('PATCH /api/anomalies/:id/resolve', () => {
      const anomalyId = new mongoose.Types.ObjectId().toString();

      for (const role of ROLES) {
        const allowedRoles = RBAC_MATRIX['PATCH /api/anomalies/:id/resolve'];
        const shouldAllow = allowedRoles.includes(role);

        it(`${role} ${shouldAllow ? 'should access' : 'should NOT access'} PATCH /api/anomalies/:id/resolve`, async () => {
          const token = generateToken(role);

          const res = await request(app)
            .patch(`/api/anomalies/${anomalyId}/resolve`)
            .set('Authorization', `Bearer ${token}`)
            .send({ status: 'RESOLVED' });

          if (shouldAllow) {
            expect(res.status).toBe(200);
          } else {
            expect(res.status).toBe(403);
          }
        });
      }
    });

    // Test GET /api/telemetry
    describe('GET /api/telemetry', () => {
      for (const role of ROLES) {
        const allowedRoles = RBAC_MATRIX['GET /api/telemetry'];
        const shouldAllow = allowedRoles.includes(role);

        it(`${role} ${shouldAllow ? 'should access' : 'should NOT access'} GET /api/telemetry`, async () => {
          const token = generateToken(role);

          const res = await request(app)
            .get('/api/telemetry')
            .set('Authorization', `Bearer ${token}`);

          if (shouldAllow) {
            expect(res.status).toBe(200);
          } else {
            expect(res.status).toBe(403);
          }
        });
      }
    });

    describe('Company invitation route role matrix', () => {
      const allowedRoles: Role[] = [UserRole.ADMIN, UserRole.SUPER_ADMIN];
      const cases = [
        {
          key: 'POST /api/company/invitations',
          method: 'post',
          path: '/api/company/invitations',
          body: { email: 'invitee@test.com', role: UserRole.VIEWER },
          success: 201,
        },
        {
          key: 'GET /api/company/invitations',
          method: 'get',
          path: '/api/company/invitations',
          success: 200,
        },
        {
          key: 'POST /api/company/invitations/:id/resend',
          method: 'post',
          path: '/api/company/invitations/rbac-invitation-id/resend',
          success: 200,
        },
        {
          key: 'DELETE /api/company/invitations/:id',
          method: 'delete',
          path: '/api/company/invitations/rbac-invitation-id',
          success: 200,
        },
      ] as const;

      for (const endpoint of cases) {
        const send = () => {
          const routeRequest = request(app)[endpoint.method](endpoint.path);
          return 'body' in endpoint ? routeRequest.send(endpoint.body) : routeRequest;
        };

        for (const role of PAYMENT_ROLES) {
          const shouldAllow = allowedRoles.includes(role);

          it(`${role} ${shouldAllow ? 'should access' : 'should NOT access'} ${endpoint.key}`, async () => {
            const res = await send().set('Authorization', `Bearer ${generateToken(role)}`);

            expect(res.status).toBe(shouldAllow ? endpoint.success : 403);
          });
        }

        it(`should reject unauthenticated ${endpoint.key} with 401`, async () => {
          const res = await send();

          expect(res.status).toBe(401);
        });
      }
    });

    describe('Payments and settlement route role matrix', () => {
      for (const endpoint of PAYMENT_ROUTE_CASES) {
        const allowedRoles = RBAC_MATRIX[endpoint.key];

        for (const role of PAYMENT_ROLES) {
          const shouldAllow = allowedRoles.includes(role);
          it(`${role} ${shouldAllow ? 'can access' : 'cannot access'} ${endpoint.key} and its alias`, async () => {
            const token = generateToken(role);

            for (const path of endpoint.paths) {
              const routeRequest =
                endpoint.method === 'GET'
                  ? request(app).get(path)
                  : endpoint.method === 'PATCH'
                    ? request(app).patch(path)
                    : request(app).post(path);
              if ('body' in endpoint) routeRequest.send(endpoint.body);

              const res = await routeRequest.set('Authorization', `Bearer ${token}`);
              expect(res.status).toBe(shouldAllow ? 200 : 403);
            }
          });
        }
      }
    });

    it('passes the authenticated organization to reads and mutations across both route aliases', async () => {
      const token = generateToken(UserRole.ADMIN);
      const paymentId = new mongoose.Types.ObjectId().toString();

      await request(app)
        .get('/api/payments')
        .query({ organizationId: new mongoose.Types.ObjectId().toString() })
        .set('Authorization', `Bearer ${token}`);
      await request(app).get('/api/settlements/summary').set('Authorization', `Bearer ${token}`);
      await request(app)
        .get(`/api/settlements/${paymentId}`)
        .set('Authorization', `Bearer ${token}`);
      await request(app)
        .patch(`/api/payments/${paymentId}/status`)
        .set('Authorization', `Bearer ${token}`)
        .send({ status: 'Pending' });
      await request(app)
        .post(`/api/settlements/${paymentId}/dispute`)
        .set('Authorization', `Bearer ${token}`)
        .send({ reason: 'scope check' });
      await request(app)
        .post(`/api/payments/${paymentId}/dispute/resolve`)
        .set('Authorization', `Bearer ${token}`)
        .send({ outcome: 'resolved' });

      expect(mockGetPaymentsService).toHaveBeenLastCalledWith(
        expect.objectContaining({ organizationId: testOrganizationId })
      );
      expect(mockGetSettlementSummaryService).toHaveBeenLastCalledWith(testOrganizationId, 'week');
      expect(mockGetPaymentByIdService).toHaveBeenLastCalledWith(paymentId, testOrganizationId);
      expect(mockUpdatePaymentStatusService).toHaveBeenLastCalledWith(
        paymentId,
        { status: 'Pending' },
        testOrganizationId
      );
      expect(mockDisputeSettlementService).toHaveBeenLastCalledWith(
        paymentId,
        { reason: 'scope check' },
        testOrganizationId,
        testUserIds[UserRole.ADMIN]
      );
      expect(mockResolveSettlementDisputeService).toHaveBeenLastCalledWith(
        paymentId,
        { outcome: 'resolved' },
        testOrganizationId,
        testUserIds[UserRole.ADMIN]
      );
    });

    // Test GET /api/health (public endpoint)
    describe('GET /api/health', () => {
      it('should be accessible without authentication', async () => {
        const res = await request(app).get('/api/health');
        expect(res.status).toBe(200);
      });
    });

    // Test POST /api/webhooks/iot (API key auth)
    describe('POST /api/webhooks/iot', () => {
      it('should accept valid API key', async () => {
        (mockApiKeyFindOne as any).mockResolvedValueOnce({
          isValid: true,
          apiKeyDoc: {
            _id: 'key123',
            organizationId: testOrganizationId,
            shipmentId: new mongoose.Types.ObjectId().toString(),
          },
        });

        const res = await request(app)
          .post('/api/webhooks/iot')
          .set('x-api-key', 'valid-api-key')
          .send({
            sensorId: 'sensor-001',
            shipmentId: new mongoose.Types.ObjectId().toString(),
            temperature: 20,
            humidity: 50,
            latitude: 0,
            longitude: 0,
            batteryLevel: 100,
            timestamp: new Date().toISOString(),
          });

        expect(res.status).toBe(202);
      });

      it('should reject invalid API key', async () => {
        (mockApiKeyFindOne as any).mockResolvedValueOnce({ isValid: false });

        const res = await request(app)
          .post('/api/webhooks/iot')
          .set('x-api-key', 'invalid-key')
          .send({
            sensorId: 'sensor-001',
            shipmentId: new mongoose.Types.ObjectId().toString(),
            temperature: 20,
            humidity: 50,
            latitude: 0,
            longitude: 0,
            batteryLevel: 100,
            timestamp: new Date().toISOString(),
          });

        expect(res.status).toBe(401);
      });
    });
  });

  describe('Viewer Role Restrictions', () => {
    it('VIEWER should NOT be able to create shipments', async () => {
      const token = generateToken(UserRole.VIEWER);

      const res = await request(app)
        .post('/api/shipments')
        .set('Authorization', `Bearer ${token}`)
        .send({
          origin: { address: 'Test', city: 'Test', country: 'US' },
          destination: { address: 'Test', city: 'Test', country: 'US' },
        });

      expect(res.status).toBe(403);
    });

    it('VIEWER should NOT be able to update shipments', async () => {
      const token = generateToken(UserRole.VIEWER);
      const shipmentId = new mongoose.Types.ObjectId().toString();

      const res = await request(app)
        .patch(`/api/shipments/${shipmentId}`)
        .set('Authorization', `Bearer ${token}`)
        .send({ status: 'DELIVERED' });

      expect(res.status).toBe(403);
    });

    it('VIEWER should NOT be able to create users (admin-only endpoint)', async () => {
      const token = generateToken(UserRole.VIEWER);

      const res = await request(app)
        .post('/api/users')
        .set('Authorization', `Bearer ${token}`)
        .send({
          email: 'newuser@test.com',
          name: 'New User',
          password: 'password123',
          role: UserRole.VIEWER,
        });

      expect(res.status).toBe(403);
    });

    it('VIEWER should be able to read shipments', async () => {
      const token = generateToken(UserRole.VIEWER);

      const res = await request(app).get('/api/shipments').set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(200);
    });

    it('VIEWER should NOT be able to read anomalies', async () => {
      const token = generateToken(UserRole.VIEWER);

      const res = await request(app).get('/api/anomalies').set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(403);
    });
  });

  describe('Customer Role Restrictions', () => {
    it('CUSTOMER should NOT be able to access analytics', async () => {
      const token = generateToken(UserRole.CUSTOMER);

      const res = await request(app)
        .get('/api/analytics/performance')
        .query({ startDate: '2026-01-01T00:00:00.000Z', endDate: '2026-01-31T23:59:59.999Z' })
        .set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(403);
    });

    it('CUSTOMER should NOT be able to create shipments', async () => {
      const token = generateToken(UserRole.CUSTOMER);

      const res = await request(app)
        .post('/api/shipments')
        .set('Authorization', `Bearer ${token}`)
        .send({
          origin: { address: 'Test', city: 'Test', country: 'US' },
          destination: { address: 'Test', city: 'Test', country: 'US' },
        });

      expect(res.status).toBe(403);
    });

    it('CUSTOMER should be able to read telemetry', async () => {
      const token = generateToken(UserRole.CUSTOMER);

      const res = await request(app).get('/api/telemetry').set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(200);
    });
  });

  describe('Unauthorized Access', () => {
    it('should reject requests without authentication', async () => {
      const endpoints: Array<[string, string, boolean]> = [
        ['GET', '/api/shipments', true],
        ['GET', '/api/analytics/performance', true],
        ['GET', '/api/anomalies', true],
        ['GET', '/api/telemetry', true],
      ];

      for (const [, path, requiresAuth] of endpoints) {
        const res =
          path === '/api/analytics/performance'
            ? await request(app).get(path).query({
                startDate: '2026-01-01T00:00:00.000Z',
                endDate: '2026-01-31T23:59:59.999Z',
              })
            : await request(app).get(path);

        if (requiresAuth) {
          expect(res.status).toBe(401);
        } else {
          expect(res.status).toBe(200);
        }
      }
    });

    it('should reject requests with invalid token', async () => {
      const res = await request(app)
        .get('/api/shipments')
        .set('Authorization', 'Bearer invalid-token');

      expect(res.status).toBe(401);
    });
  });
});
