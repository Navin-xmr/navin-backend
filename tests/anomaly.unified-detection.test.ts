import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import mongoose from 'mongoose';
import { connectMongo, disconnectMongo } from '../src/infra/mongo/connection.js';
import { flushUntilIdle } from './helpers/flush.js';
import { socketIoMock } from './helpers/socketContract.js';

const emitAnomalyDetected = jest.fn();

await jest.unstable_mockModule('../src/infra/socket/io.js', () =>
  socketIoMock({ emitAnomalyDetected })
);

const { Shipment } = await import('../src/modules/shipments/shipments.model.js');
const { Telemetry } = await import('../src/modules/telemetry/telemetry.model.js');
const { Anomaly } = await import('../src/modules/anomaly/anomaly.model.js');
const { TelemetryThreshold } = await import(
  '../src/modules/telemetry/telemetryThreshold.model.js'
);
const { processIotWebhook } = await import('../src/modules/webhooks/iot.service.js');
const { bulkIngestTelemetry } = await import('../src/modules/telemetry/telemetry.service.js');

describe('Unified telemetry anomaly detection', () => {
  const organizationId = new mongoose.Types.ObjectId();
  let shipmentId: string;

  async function configureThresholds(maxTemp: number, minTemp: number): Promise<void> {
    await TelemetryThreshold.findOneAndUpdate(
      { organizationId, shipmentType: 'DEFAULT' },
      {
        maxTemp,
        minTemp,
        maxHumidity: 80,
        minHumidity: 0,
        minBatteryLevel: 0,
      },
      { upsert: true }
    );
  }

  async function createShipment(): Promise<string> {
    const shipment = await Shipment.create({
      trackingNumber: `ANOM-${Date.now()}-${Math.random()}`,
      origin: 'Warehouse A',
      destination: 'Store B',
      status: 'IN_TRANSIT',
      enterpriseId: organizationId,
      logisticsId: new mongoose.Types.ObjectId(),
    });
    return shipment._id.toString();
  }

  async function waitFor(
    condition: () => boolean | Promise<boolean>,
    timeoutMs = 5000
  ): Promise<void> {
    const startedAt = Date.now();
    while (Date.now() - startedAt < timeoutMs) {
      if (await condition()) return;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error('Timed out waiting for background anomaly detection');
  }

  async function createGpslessHistory(shipment: string): Promise<void> {
    for (let i = 0; i < 2; i += 1) {
      await Telemetry.create({
        shipmentId: shipment,
        temperature: 10,
        humidity: 50,
        latitude: 0,
        longitude: 0,
        batteryLevel: 80,
        timestamp: new Date(Date.now() - (i + 1) * 60_000),
        dataHash: `history-${i}`,
        rawPayload: {},
      });
    }
  }

  beforeAll(async () => {
    await connectMongo(process.env.MONGO_URI!);
  });

  afterAll(async () => {
    await disconnectMongo();
  });

  beforeEach(async () => {
    emitAnomalyDetected.mockClear();
    await Anomaly.deleteMany({});
    await Telemetry.deleteMany({});
    await Shipment.deleteMany({});
    await TelemetryThreshold.deleteMany({});
    shipmentId = await createShipment();
  });

  afterEach(async () => {
    await flushUntilIdle();
  });

  it('IoT webhook persists 0°C max and -5°C min temperature breaches', async () => {
    await configureThresholds(0, -5);
    const base = {
      shipmentId,
      humidity: 50,
      latitude: 10,
      longitude: 20,
      batteryLevel: 80,
      timestamp: new Date(),
    };

    await processIotWebhook({ ...base, temperature: 1 } as never);
    await waitFor(async () => (await Anomaly.countDocuments({ shipmentId })) === 1);

    await processIotWebhook({
      ...base,
      temperature: -6,
      timestamp: new Date(Date.now() + 1000),
    } as never);
    await waitFor(
      async () =>
        (await Anomaly.countDocuments({ shipmentId })) === 2 &&
        emitAnomalyDetected.mock.calls.length === 2
    );

    const anomalies = await Anomaly.find({ shipmentId }).sort({ timestamp: 1 }).lean();
    expect(anomalies.map(a => a.type)).toEqual(['TEMPERATURE_EXCEEDED', 'TEMPERATURE_BELOW_MIN']);

    const telemetry = await Telemetry.find({ shipmentId }).sort({ timestamp: 1 }).lean();
    expect(telemetry).toHaveLength(2);
    expect(telemetry.every(t => t.isAnomaly === true && t.anomalyType === 'TEMPERATURE_BREACH')).toBe(
      true
    );
    expect(emitAnomalyDetected).toHaveBeenCalledTimes(2);
  });

  it('bulk ingest persists 0°C max and -5°C min temperature breaches', async () => {
    await configureThresholds(0, -5);

    await bulkIngestTelemetry([
      {
        shipmentId,
        temperature: 1,
        humidity: 50,
        latitude: 10,
        longitude: 20,
        batteryLevel: 80,
        timestamp: new Date(),
      },
      {
        shipmentId,
        temperature: -6,
        humidity: 50,
        latitude: 10,
        longitude: 20,
        batteryLevel: 80,
        timestamp: new Date(Date.now() + 1000),
      },
    ]);
    await waitFor(
      async () =>
        (await Anomaly.countDocuments({ shipmentId })) === 2 &&
        emitAnomalyDetected.mock.calls.length === 2
    );

    const anomalies = await Anomaly.find({ shipmentId }).sort({ timestamp: 1 }).lean();
    expect(anomalies.map(a => a.type)).toEqual(['TEMPERATURE_EXCEEDED', 'TEMPERATURE_BELOW_MIN']);

    const telemetry = await Telemetry.find({ shipmentId }).sort({ timestamp: 1 }).lean();
    expect(telemetry).toHaveLength(2);
    expect(telemetry.every(t => t.isAnomaly === true && t.anomalyType === 'TEMPERATURE_BREACH')).toBe(
      true
    );
    expect(emitAnomalyDetected).toHaveBeenCalledTimes(2);
  });

  it('IoT webhook persists SHOCK_EVENT and GPS_LOST anomalies', async () => {
    await configureThresholds(25, 0);
    await createGpslessHistory(shipmentId);

    await processIotWebhook({
      shipmentId,
      temperature: 10,
      humidity: 50,
      latitude: 0,
      longitude: 0,
      batteryLevel: 80,
      shockMagnitude: 3.5,
      timestamp: new Date(),
    } as never);
    await waitFor(
      async () =>
        (await Anomaly.countDocuments({ shipmentId })) === 2 &&
        emitAnomalyDetected.mock.calls.length === 2
    );

    const anomalies = await Anomaly.find({ shipmentId }).lean();
    expect(anomalies.map(a => a.type).sort()).toEqual(['GPS_LOST', 'SHOCK_EVENT']);

    const flagged = await Telemetry.findOne({ shipmentId, isAnomaly: true }).lean();
    expect(flagged).not.toBeNull();
    expect(['SHOCK_EVENT', 'GPS_LOST']).toContain(flagged?.anomalyType);
    expect(emitAnomalyDetected).toHaveBeenCalledTimes(2);
  });

  it('bulk ingest persists SHOCK_EVENT and GPS_LOST anomalies', async () => {
    await configureThresholds(25, 0);
    await createGpslessHistory(shipmentId);

    await bulkIngestTelemetry([
      {
        shipmentId,
        temperature: 10,
        humidity: 50,
        latitude: 0,
        longitude: 0,
        batteryLevel: 80,
        shockMagnitude: 3.5,
        timestamp: new Date(),
      },
    ]);
    await waitFor(
      async () =>
        (await Anomaly.countDocuments({ shipmentId })) === 2 &&
        emitAnomalyDetected.mock.calls.length === 2
    );

    const anomalies = await Anomaly.find({ shipmentId }).lean();
    expect(anomalies.map(a => a.type).sort()).toEqual(['GPS_LOST', 'SHOCK_EVENT']);

    const flagged = await Telemetry.findOne({ shipmentId, isAnomaly: true }).lean();
    expect(flagged).not.toBeNull();
    expect(['SHOCK_EVENT', 'GPS_LOST']).toContain(flagged?.anomalyType);
    expect(emitAnomalyDetected).toHaveBeenCalledTimes(2);
  });
});
