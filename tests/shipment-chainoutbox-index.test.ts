import { describe, expect, it } from '@jest/globals';
import { Shipment } from '../src/modules/shipments/shipments.model.js';

describe('ShipmentSchema chainOutbox polling index (#1157)', () => {
  it('defines a partial compound index on chainOutbox.status and chainOutbox.availableAt', () => {
    const indexes = Shipment.schema.indexes();
    const outboxIndex = indexes.find(
      ([keys]) =>
        (keys as Record<string, unknown>)['chainOutbox.status'] === 1 &&
        (keys as Record<string, unknown>)['chainOutbox.availableAt'] === 1
    );

    expect(outboxIndex).toBeDefined();
    expect(outboxIndex?.[1]).toMatchObject({
      partialFilterExpression: {
        'chainOutbox.status': { $in: ['pending_chain', 'processing'] },
      },
    });
  });

  it('preserves existing shipment operational and chain indexes alongside soft-delete middleware', () => {
    const indexKeys = Shipment.schema.indexes().map(([keys]) => keys);
    expect(indexKeys).toContainEqual({ status: 1, createdAt: -1 });
    expect(indexKeys).toContainEqual({ enterpriseId: 1, createdAt: -1 });
    expect(indexKeys).toContainEqual({ logisticsId: 1, createdAt: -1 });
    expect(indexKeys).toContainEqual({ createdAt: -1, _id: -1 });
    expect(indexKeys).toContainEqual({ chainShipmentId: 1 });
  });
});
