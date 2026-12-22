import { describe, expect, beforeEach, afterEach, it, jest } from '@jest/globals';
import { Telemetry } from '../src/modules/telemetry/telemetry.model.js';
import { Shipment } from '../src/modules/shipments/shipments.model.js';
import { getTelemetryService } from '../src/modules/telemetry/telemetry.service.js';
import request from 'supertest';
import { signToken } from './fixtures/factories.js';
import type { Application } from 'express';

/** @see docs/telemetry-pipeline.md */
// Relative specifier (not file://) so jest.unstable_mockModule resolves like production imports
const socketIoPath = '../src/infra/socket/io.js';

/**
 * Regression tests for controller bug fixes in getTelemetry.
 * Validates Requirements 3.1, 3.2.
 */
describe('getTelemetry controller bug fixes', () => {

  // Generate a valid JWT for auth
  const validToken = signToken({ userId: '671000000000000000000001', role: 'ADMIN', organizationId: '671000000000000000000002', jti: 'test-jti-regression' }, { expiresIn: '1h' });

  describe('page parameter â€” no ReferenceError (Requirement 3.1)', () => {
    let app: Application;

    const mockTelemetryFind = jest.fn<() => { select: () => { sort: () => { limit: () => { lean: () => Promise<[]> } } } }>();
    const mockShipmentFind = jest.fn<() => { select: () => { lean: () => Promise<[]> } }>();

    beforeEach(async () => {
      jest.clearAllMocks();
      jest.resetModules();

      // Stub Telemetry.find to return an empty result (avoids DB)
      mockTelemetryFind.mockReturnValue({
        select: () => ({
          sort: () => ({
            limit: () => ({
              lean: async () => [],
            }),
          }),
        }),
      } as ReturnType<typeof mockTelemetryFind>);

      // Stub Shipment.find for organizationId lookup
      mockShipmentFind.mockReturnValue({
        select: () => ({
          lean: async () => [],
        }),
      } as ReturnType<typeof mockShipmentFind>);

      await jest.unstable_mockModule('../src/modules/telemetry/telemetry.model.js', () => ({
        Telemetry: {
          find: mockTelemetryFind,
        },
        TelemetryAnchorStatus: {
          PENDING_ANCHOR: 'PENDING_ANCHOR',
          ANCHORED: 'ANCHORED',
          ANCHOR_FAILED: 'ANCHOR_FAILED',
        },
      }));

      await jest.unstable_mockModule('../src/modules/shipments/shipments.model.js', () => ({
        Shipment: {
          find: mockShipmentFind,
          findById: jest.fn(),
          findByIdAndUpdate: jest.fn(),
        },
        ShipmentStatus: {
          CREATED: 'CREATED',
          IN_TRANSIT: 'IN_TRANSIT',
          DELIVERED: 'DELIVERED',
          CANCELLED: 'CANCELLED',
        },
      }));

      await jest.unstable_mockModule(socketIoPath, () => ({
        initSocketIO: jest.fn(),
        getIO: jest.fn(),
        emitAnomalyDetected: jest.fn(),
        emitTelemetryUpdate: jest.fn(),
      emitPaymentStatusChange: jest.fn(),
        emitStatusUpdate: jest.fn(),
      }));

      await jest.unstable_mockModule('../src/infra/redis/queue.js', () => ({
        pushAlertJob: jest.fn(),
        pushStellarAnchorJob: jest.fn(),
        pushStellarProofAnchorJob: jest.fn(),
        getTransactionQueue: jest.fn(),
        getRedisClient: jest.fn(),
      }));

      await jest.unstable_mockModule('../src/modules/anomaly/anomaly.service.js', () => ({
        detectAnomaly: jest.fn(),
      }));

      const appModule = await import('../src/app.js');
      app = appModule.buildApp();
    });

    it('GET /api/telemetry?page=1 returns 200 (not 500 ReferenceError)', async () => {
      const res = await request(app)
        .get('/api/telemetry?page=1')
        .set('Authorization', `Bearer ${validToken}`);

      // Before the fix this threw ReferenceError: pageNumber is not defined â†’ 500
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
    });
  });

  describe('getTelemetryService organization scoping', () => {
    afterEach(async () => {
      await Telemetry.deleteMany({});
      await Shipment.deleteMany({});
    });

    it('returns telemetry only for shipments owned by the caller organization', async () => {
      const callerOrganizationId = '671000000000000000000002';
      const otherOrganizationId = '671000000000000000000003';

      const enterpriseShipment = await Shipment.create({
        trackingNumber: 'ORG-A-ENTERPRISE',
        origin: 'A',
        destination: 'B',
        enterpriseId: callerOrganizationId,
        logisticsId: '671000000000000000000004',
      });
      const logisticsShipment = await Shipment.create({
        trackingNumber: 'ORG-A-LOGISTICS',
        origin: 'C',
        destination: 'D',
        enterpriseId: '671000000000000000000005',
        logisticsId: callerOrganizationId,
      });
      const otherShipment = await Shipment.create({
        trackingNumber: 'ORG-B',
        origin: 'E',
        destination: 'F',
        enterpriseId: otherOrganizationId,
        logisticsId: '671000000000000000000006',
      });

      await Telemetry.create([
        {
          shipmentId: enterpriseShipment._id,
          temperature: 20,
          humidity: 50,
          latitude: 1,
          longitude: 2,
          batteryLevel: 90,
          timestamp: new Date(),
          dataHash: 'enterprise-hash',
          rawPayload: {},
        },
        {
          shipmentId: logisticsShipment._id,
          temperature: 21,
          humidity: 51,
          latitude: 3,
          longitude: 4,
          batteryLevel: 80,
          timestamp: new Date(),
          dataHash: 'logistics-hash',
          rawPayload: {},
        },
        {
          shipmentId: otherShipment._id,
          temperature: 22,
          humidity: 52,
          latitude: 5,
          longitude: 6,
          batteryLevel: 70,
          timestamp: new Date(),
          dataHash: 'other-hash',
          rawPayload: {},
        },
      ]);

      const result = await getTelemetryService({
        limit: 20,
        organizationId: callerOrganizationId,
      });

      expect(result.data).toHaveLength(2);
      const shipmentIds = (
        result.data as Array<{ shipmentId: { toString(): string } }>
      ).map(record => record.shipmentId.toString());
      expect(shipmentIds.sort()).toEqual(
        [enterpriseShipment._id.toString(), logisticsShipment._id.toString()].sort()
      );
    });
  });

  describe('from/to forwarding to service (Requirement 3.2)', () => {
    let app: Application;
    let capturedFindQuery: Record<string, unknown> | undefined;

    // Do NOT mock telemetry.service — a sticky unstable_mockModule stub for
    // bulkIngestTelemetry would prevent later suites from exercising the real
    // emitTelemetryUpdate path (Issue #255).
    const mockTelemetryFind = jest.fn((query: Record<string, unknown>) => {
      capturedFindQuery = query;
      // Mongoose Query is mutable/chainable: limit() then lean() on the same object
      const chain: {
        select: () => typeof chain;
        sort: () => typeof chain;
        skip: () => typeof chain;
        limit: () => typeof chain;
        lean: () => Promise<unknown[]>;
      } = {
        select: () => chain,
        sort: () => chain,
        skip: () => chain,
        limit: () => chain,
        lean: async () => [],
      };
      return chain;
    });

    const mockShipmentFind = jest.fn(() => ({
      select: () => ({
        lean: async () => [{ _id: 'aabbccddeeff001122334455' }],
      }),
    }));

    beforeEach(async () => {
      jest.clearAllMocks();
      jest.resetModules();
      capturedFindQuery = undefined;

      await jest.unstable_mockModule(socketIoPath, () => ({
        initSocketIO: jest.fn(),
        getIO: jest.fn(),
        emitAnomalyDetected: jest.fn(),
        emitTelemetryUpdate: jest.fn(),
      emitPaymentStatusChange: jest.fn(),
        emitStatusUpdate: jest.fn(),
      }));

      await jest.unstable_mockModule('../src/infra/redis/queue.js', () => ({
        pushAlertJob: jest.fn(),
        pushStellarAnchorJob: jest.fn(),
        pushStellarProofAnchorJob: jest.fn(),
        getTransactionQueue: jest.fn(),
        getRedisClient: jest.fn(),
      }));

      await jest.unstable_mockModule('../src/modules/telemetry/telemetry.model.js', () => ({
        Telemetry: { find: mockTelemetryFind },
        TelemetryAnchorStatus: {
          PENDING_ANCHOR: 'PENDING_ANCHOR',
          ANCHORED: 'ANCHORED',
          ANCHOR_FAILED: 'ANCHOR_FAILED',
        },
      }));

      await jest.unstable_mockModule('../src/modules/shipments/shipments.model.js', () => ({
        Shipment: {
          find: mockShipmentFind,
          findById: jest.fn(),
          findByIdAndUpdate: jest.fn(),
        },
        ShipmentStatus: {
          CREATED: 'CREATED',
          IN_TRANSIT: 'IN_TRANSIT',
          DELIVERED: 'DELIVERED',
          CANCELLED: 'CANCELLED',
        },
      }));

      await jest.unstable_mockModule('../src/modules/anomaly/anomaly.service.js', () => ({
        detectAnomaly: jest.fn(),
      }));

      const appModule = await import('../src/app.js');
      app = appModule.buildApp();
    });

    it('GET /api/telemetry?from=...&to=... forwards Date objects into the telemetry query', async () => {
      const fromStr = '2026-01-01T00:00:00.000Z';
      const toStr = '2026-12-31T23:59:59.000Z';

      const res = await request(app)
        .get(`/api/telemetry?from=${fromStr}&to=${toStr}`)
        .set('Authorization', `Bearer ${validToken}`);

      expect(res.status).toBe(200);
      expect(mockTelemetryFind).toHaveBeenCalledTimes(1);
      expect(capturedFindQuery).toBeDefined();

      const timestamp = capturedFindQuery?.['timestamp'] as { $gte?: Date; $lte?: Date };
      // Zod coerces the string to a Date before the controller/service runs
      expect(timestamp.$gte).toBeInstanceOf(Date);
      expect(timestamp.$lte).toBeInstanceOf(Date);
      expect(timestamp.$gte!.toISOString()).toBe(fromStr);
      expect(timestamp.$lte!.toISOString()).toBe(toStr);
    });
  });
});
