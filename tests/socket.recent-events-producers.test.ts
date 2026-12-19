/**
 * #1139 — every live shipment emit also records the event for the polling
 * fallback, under the SOCKET_EVENTS name the socket emit uses.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, jest } from '@jest/globals';
import { createServer, type Server as HttpServer } from 'http';
import { Types } from 'mongoose';

const recordShipmentEvent = jest.fn<(...args: unknown[]) => Promise<void>>();
const fanoutMock = {
  getUserIdsForShipment: jest.fn(async () => [] as string[]),
  fanoutStatusUpdate: jest.fn(async () => undefined),
  fanoutAnomalyDetected: jest.fn(async () => undefined),
  fanoutLocationUpdate: jest.fn(async () => undefined),
  fanoutSettlementStatus: jest.fn(async () => undefined),
  fanoutNotificationToUser: jest.fn(),
  safeFanout: jest.fn(async () => undefined),
};

jest.resetModules();
await jest.unstable_mockModule('../src/infra/redis/shipmentRecentEvents.js', () => ({
  recordShipmentEvent,
}));
await jest.unstable_mockModule('../src/infra/sse/fanout.js', () => fanoutMock);

const io = await import('../src/infra/socket/io.js');
const { SOCKET_EVENTS } = await import('../src/shared/types/socketEvents.js');

const shipmentId = new Types.ObjectId().toHexString();
const timestamp = new Date().toISOString();
let server: HttpServer;

describe('socket emitters record recent events (#1139)', () => {
  beforeAll(() => {
    server = createServer();
    io.initSocketIO(server);
  });

  afterAll(async () => {
    await io.closeSocketIO();
    server.close();
  });

  beforeEach(() => recordShipmentEvent.mockClear());

  it('records shipment:status', () => {
    const payload = { shipmentId, status: 'IN_TRANSIT' as const, timestamp };
    io.emitStatusUpdate(shipmentId, payload);
    expect(recordShipmentEvent).toHaveBeenCalledWith(shipmentId, {
      type: SOCKET_EVENTS.SHIPMENT_STATUS,
      ...payload,
    });
  });

  it('records location:update', () => {
    const payload = {
      telemetryId: 't1',
      shipmentId,
      sensorId: 's1',
      temperature: 4,
      humidity: 40,
      latitude: 6.5,
      longitude: 3.4,
      batteryLevel: 90,
      timestamp,
      dataHash: 'hash',
      anchorStatus: 'PENDING_ANCHOR' as const,
    };
    io.emitTelemetryUpdate(shipmentId, payload);
    expect(recordShipmentEvent).toHaveBeenCalledWith(shipmentId, {
      type: SOCKET_EVENTS.LOCATION_UPDATE,
      ...payload,
    });
  });

  it('records anomaly:detected with the anomaly kind as anomalyType', () => {
    const payload = {
      anomalyId: 'a1',
      shipmentId,
      type: 'BATTERY_LOW' as const,
      severity: 'LOW' as const,
      message: 'Battery low',
      timestamp,
      resolved: false,
    };
    io.emitAnomalyDetected(shipmentId, payload);
    expect(recordShipmentEvent).toHaveBeenCalledWith(shipmentId, {
      ...payload,
      type: SOCKET_EVENTS.ANOMALY_DETECTED,
      anomalyType: 'BATTERY_LOW',
    });
  });

  it('records settlement:status', () => {
    const payload = {
      paymentId: 'p1',
      shipmentId,
      oldStatus: 'PENDING',
      newStatus: 'COMPLETED',
      amount: 100,
      timestamp,
    };
    io.emitPaymentStatusChange(shipmentId, payload);
    expect(recordShipmentEvent).toHaveBeenCalledWith(shipmentId, {
      type: SOCKET_EVENTS.SETTLEMENT_STATUS,
      ...payload,
    });
  });
});
