import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { Types } from 'mongoose';
import { redisMock } from './fixtures/factories.js';
import { Anomaly } from '../src/modules/anomaly/anomaly.model.js';
import { Shipment } from '../src/modules/shipments/shipments.model.js';

const redisStore = new Map<string, string>();
await jest.unstable_mockModule('../src/infra/redis/connection.js', () => redisMock(redisStore));
const { getAnomalyStatsService } = await import('../src/modules/anomaly/anomaly.service.js');

describe('#297 getAnomalyStatsService', () => {
  beforeEach(() => {
    redisStore.clear();
  });

  afterEach(async () => {
    await Anomaly.deleteMany({});
    await Shipment.deleteMany({});
  });

  it('isolates stats to shipments owned by the caller organization', async () => {
    const callerOrganizationId = new Types.ObjectId();
    const otherOrganizationId = new Types.ObjectId();

    const enterpriseShipment = await Shipment.create({
      trackingNumber: 'ORG-A-ENTERPRISE',
      origin: 'A',
      destination: 'B',
      enterpriseId: callerOrganizationId,
      logisticsId: new Types.ObjectId(),
    });
    const logisticsShipment = await Shipment.create({
      trackingNumber: 'ORG-A-LOGISTICS',
      origin: 'C',
      destination: 'D',
      enterpriseId: new Types.ObjectId(),
      logisticsId: callerOrganizationId,
    });
    const otherShipment = await Shipment.create({
      trackingNumber: 'ORG-B',
      origin: 'E',
      destination: 'F',
      enterpriseId: otherOrganizationId,
      logisticsId: new Types.ObjectId(),
    });

    await Anomaly.create([
      {
        shipmentId: enterpriseShipment._id,
        timestamp: new Date(),
        type: 'TEMPERATURE_EXCEEDED',
        severity: 'HIGH',
        message: 'Caller active anomaly',
        resolved: false,
      },
      {
        shipmentId: logisticsShipment._id,
        timestamp: new Date(),
        type: 'BATTERY_LOW',
        severity: 'LOW',
        message: 'Caller resolved anomaly',
        resolved: true,
      },
      {
        shipmentId: otherShipment._id,
        timestamp: new Date(),
        type: 'TEMPERATURE_EXCEEDED',
        severity: 'HIGH',
        message: 'Other organization anomaly',
        resolved: false,
      },
    ]);

    const stats = await getAnomalyStatsService(callerOrganizationId.toString());

    expect(stats.totalActive).toBe(1);
    expect(stats.bySeverity).toEqual({ CRITICAL: 0, HIGH: 1, MEDIUM: 0, LOW: 0 });
    expect(stats.byType).toEqual({ TEMPERATURE_EXCEEDED: 1 });
    expect(stats.resolutionRate).toBeCloseTo(0.5);
  });
});
