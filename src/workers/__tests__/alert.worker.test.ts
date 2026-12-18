import { describe, expect, it, jest } from '@jest/globals';

const notifyShipmentUsersMock =
  jest.fn<
    (
      shipmentId: string,
      input: { type: 'shipments'; title: string; description: string }
    ) => Promise<void>
  >();

jest.unstable_mockModule('bullmq', () => ({
  Worker: jest.fn().mockImplementation(() => ({ on: jest.fn() })),
}));

jest.unstable_mockModule('../../infra/redis/connection.js', () => ({
  getBullMQConnection: () => ({ host: 'localhost', port: 6379 }),
}));

jest.unstable_mockModule('../../infra/notifications/notify.js', () => ({
  notifyShipmentUsers: notifyShipmentUsersMock,
}));

const { processAlert } = await import('../alert.worker.js');

describe('alert worker', () => {
  it('creates a shipment notification for queued alert data', async () => {
    const data = {
      type: 'ANOMALY',
      message: 'Temperature spike',
      shipmentId: '507f1f77bcf86cd799439011',
      severity: 'HIGH',
    };

    await processAlert({ data } as Parameters<typeof processAlert>[0]);

    expect(notifyShipmentUsersMock).toHaveBeenCalledWith(data.shipmentId, {
      type: 'shipments',
      title: 'Shipment alert',
      description: data.message,
    });
  });
});
