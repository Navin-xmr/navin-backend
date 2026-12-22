import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { Types } from 'mongoose';

import { getAnalyticsSummary } from '../src/modules/analytics/analytics.service.js';
import { Shipment } from '../src/modules/shipments/shipments.model.js';

describe('analytics summary organization scoping against MongoDB', () => {
  const enterpriseOrg = new Types.ObjectId();
  const logisticsOrg = new Types.ObjectId();
  const otherOrg = new Types.ObjectId();
  const records = [
    {
      trackingNumber: `ANALYTICS-ENTERPRISE-${new Types.ObjectId().toString()}`,
      origin: 'Lagos',
      destination: 'Abuja',
      enterpriseId: enterpriseOrg,
      logisticsId: otherOrg,
    },
    {
      trackingNumber: `ANALYTICS-LOGISTICS-${new Types.ObjectId().toString()}`,
      origin: 'Lagos',
      destination: 'Kano',
      enterpriseId: otherOrg,
      logisticsId: logisticsOrg,
    },
    {
      trackingNumber: `ANALYTICS-OTHER-${new Types.ObjectId().toString()}`,
      origin: 'Abuja',
      destination: 'Kano',
      enterpriseId: otherOrg,
      logisticsId: otherOrg,
    },
  ];

  beforeAll(async () => {
    await Shipment.create(records);
  });

  afterAll(async () => {
    await Shipment.deleteMany({
      trackingNumber: { $in: records.map(record => record.trackingNumber) },
    });
  });

  it('includes shipments where the organization is enterprise or logistics', async () => {
    const [enterpriseSummary, logisticsSummary] = await Promise.all([
      getAnalyticsSummary({ organizationId: enterpriseOrg.toString() }),
      getAnalyticsSummary({ organizationId: logisticsOrg.toString() }),
    ]);

    expect(enterpriseSummary.totalShipmentsThisMonth).toBe(1);
    expect(logisticsSummary.totalShipmentsThisMonth).toBe(1);
  });
});
