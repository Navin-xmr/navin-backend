import { beforeEach, describe, expect, it, jest } from '@jest/globals';

describe('shipment status cache invalidation', () => {
  beforeEach(() => {
    jest.resetModules();
    jest.clearAllMocks();
  });

  it('invalidates analytics cache when shipment status changes', async () => {
    const save = jest.fn(async () => undefined);
    const shipmentDoc = {
      _id: 'shipment-1',
      status: 'IN_TRANSIT',
      milestones: [] as Array<Record<string, unknown>>,
      updatedAt: new Date(),
      save,
    };

    const invalidateAnalyticsPerformanceCache = jest.fn(async () => undefined);
    const emitStatusUpdate = jest.fn();

    await jest.unstable_mockModule('../src/modules/shipments/shipments.model.js', () => ({
      Shipment: {
        findById: jest.fn(async () => shipmentDoc),
        find: jest.fn(),
      },
      ShipmentStatus: {
        CREATED: 'CREATED',
        IN_TRANSIT: 'IN_TRANSIT',
        DELIVERED: 'DELIVERED',
        CANCELLED: 'CANCELLED',
      },
    }));

    // #1007: status anchoring has its own tests (shipments.status-anchor.test.ts).
    await jest.unstable_mockModule('../src/modules/shipments/shipmentStatusAnchor.js', () => ({
      anchorShipmentStatus: async () => null,
    }));
    await jest.unstable_mockModule('../src/modules/users/users.model.js', () => ({
      UserModel: {
        findById: jest.fn(),
      },
    }));

    await jest.unstable_mockModule('../src/infra/socket/io.js', () => ({
      emitStatusUpdate,
      emitPaymentStatusChange: jest.fn(),
      emitTelemetryUpdate: jest.fn(),
      emitAnomalyDetected: jest.fn(),
    }));

    await jest.unstable_mockModule('../src/modules/analytics/analytics.cache.js', () => ({
      invalidateAnalyticsPerformanceCache,
    }));

    await jest.unstable_mockModule('../src/shared/utils/auditLog.js', () => ({
      auditLog: jest.fn(),
    }));

    await jest.unstable_mockModule('../src/modules/ledger/ledger.service.js', () => ({
      createLedgerBlockService: jest.fn(async () => ({ _id: 'lb-1' })),
    }));

    const { updateShipmentStatusService } = await import('../src/modules/shipments/shipments.service.js');

    const result = await updateShipmentStatusService('shipment-1', 'DELIVERED');

    expect(result).toBeTruthy();
    expect(invalidateAnalyticsPerformanceCache).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledTimes(1);
    expect(emitStatusUpdate).toHaveBeenCalledTimes(1);
  });
});
