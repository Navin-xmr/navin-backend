/**
 * Tests for bulkIngestTelemetry — batch efficiency and correctness.
 *
 * Covers:
 *  - Partial invalid sensor handling (throws 404 for unresolvable sensorId, keeps valid items)
 *  - Exact persisted counts (insertMany called once with all resolved docs)
 *  - Deduplicated ETA cache invalidation (invalidateShipmentEtaCache called once per unique shipmentId)
 *  - Single $in query for sensorId → shipmentId resolution
 *
 * ESM mock order: jest.resetModules() → jest.unstable_mockModule() → dynamic import.
 */
import { describe, it, expect, jest, beforeEach } from '@jest/globals';
import { Types } from 'mongoose';

// ── Stable mock fn refs (declared before resetModules + mockModule) ───────────

const mockInsertMany = jest.fn<(docs: unknown[]) => Promise<unknown[]>>();
const mockShipmentFind = jest.fn<() => Promise<unknown[]>>();
const mockInvalidateCache = jest.fn<(id: string) => Promise<void>>();
const mockPushAnchorJob = jest.fn<() => Promise<void>>();
const mockEmitTelemetryUpdate = jest.fn();
const mockDetectAnomaly = jest.fn<() => Promise<{ detected: boolean; anomalies: unknown[] }>>();

// ── Wire mocks ────────────────────────────────────────────────────────────────

jest.resetModules();

await jest.unstable_mockModule('../src/modules/telemetry/telemetry.model.js', () => ({
  Telemetry: {
    create: jest.fn(),
    insertMany: mockInsertMany,
    find: jest.fn(),
    findOne: jest.fn(),
    findOneAndUpdate: jest.fn(),
    findByIdAndUpdate: jest.fn(),
    deleteMany: jest.fn(),
    updateMany: jest.fn(),
    updateOne: jest.fn(),
  },
  TelemetryAnchorStatus: {
    PENDING_ANCHOR: 'PENDING_ANCHOR',
    ANCHORED: 'ANCHORED',
    ANCHOR_FAILED: 'ANCHOR_FAILED',
    VERIFIED: 'VERIFIED',
  },
}));

await jest.unstable_mockModule('../src/modules/shipments/shipments.model.js', () => ({
  Shipment: {
    find: (...args: unknown[]) => ({
      select: () => ({
        lean: () => mockShipmentFind(...(args as [])),
      }),
    }),
    findOne: jest.fn(),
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

await jest.unstable_mockModule('../src/modules/shipments/shipmentsEta.cache.js', () => ({
  invalidateShipmentEtaCache: mockInvalidateCache,
}));

await jest.unstable_mockModule('../src/infra/redis/queue.js', () => ({
  pushAlertJob: jest.fn(),
  pushStellarAnchorJob: mockPushAnchorJob,
  getTransactionQueue: jest.fn(),
  getRedisClient: jest.fn(),
}));

await jest.unstable_mockModule('../src/infra/socket/io.js', () => ({
  emitTelemetryUpdate: mockEmitTelemetryUpdate,
  emitAnomalyDetected: jest.fn(),
  emitStatusUpdate: jest.fn(),
  emitPaymentStatusChange: jest.fn(),
  emitNotificationNew: jest.fn(),
  initSocketIO: jest.fn(),
  getIO: jest.fn(),
  closeSocketIO: jest.fn(async () => undefined),
  getActiveUsers: jest.fn(() => new Map()),
}));

await jest.unstable_mockModule('../src/modules/anomaly/anomaly.service.js', () => ({
  detectAnomaly: mockDetectAnomaly,
}));

const { bulkIngestTelemetry } = await import('../src/modules/telemetry/telemetry.service.js');
const { AppError } = await import('../src/shared/http/errors.js');

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeShipmentDoc(sensorId: string, shipmentId?: string) {
  const id = shipmentId ?? new Types.ObjectId().toHexString();
  return {
    _id: { toString: () => id },
    offChainMetadata: { sensorId },
  };
}

/** Build a synthetic telemetry doc array matching what the service reads from insertMany results. */
function makeInsertedDocs(shipmentIds: string[]) {
  return shipmentIds.map((shipmentId, i) => ({
    _id: { toString: () => `inserted-id-${i + 1}` },
    shipmentId: { toString: () => shipmentId },
    sensorId: shipmentId,
    temperature: 20,
    humidity: 50,
    latitude: 0,
    longitude: 0,
    batteryLevel: 100,
    timestamp: new Date('2026-01-01T00:00:00Z'),
    dataHash: 'mock-hash',
    anchorStatus: 'PENDING_ANCHOR' as const,
    stellarTxHash: undefined,
  }));
}

function baseItem(shipmentId: string) {
  return {
    shipmentId,
    temperature: 22,
    humidity: 55,
    latitude: 1,
    longitude: 2,
    batteryLevel: 90,
    timestamp: new Date('2026-06-01T00:00:00Z'),
  };
}

function sensorItem(sensorId: string) {
  return {
    sensorId,
    temperature: 22,
    humidity: 55,
    latitude: 1,
    longitude: 2,
    batteryLevel: 90,
    timestamp: new Date('2026-06-01T00:00:00Z'),
  };
}

// ── Tests ─────────────────────────────────────────────────────────────────────

beforeEach(() => {
  jest.clearAllMocks();
  mockDetectAnomaly.mockResolvedValue({ detected: false, anomalies: [] });
  mockPushAnchorJob.mockResolvedValue(undefined);
  mockInvalidateCache.mockResolvedValue(undefined);
});

// ── Persisted count ───────────────────────────────────────────────────────────

describe('bulkIngestTelemetry — exact persisted counts', () => {
  it('calls insertMany exactly once and with the correct number of docs', async () => {
    const id1 = new Types.ObjectId().toHexString();
    const id2 = new Types.ObjectId().toHexString();
    const items = [baseItem(id1), baseItem(id2)];

    mockShipmentFind.mockResolvedValue([]);
    mockInsertMany.mockResolvedValue(makeInsertedDocs([id1, id2]));

    const result = await bulkIngestTelemetry(items);

    expect(mockInsertMany).toHaveBeenCalledTimes(1);
    const [docs] = mockInsertMany.mock.calls[0] as [unknown[]];
    expect(docs).toHaveLength(2);
    expect(result.insertedCount).toBe(2);
    expect(result.insertedIds).toHaveLength(2);
  });

  it('reports insertedCount === 1 for a single item', async () => {
    const id = new Types.ObjectId().toHexString();
    mockShipmentFind.mockResolvedValue([]);
    mockInsertMany.mockResolvedValue(makeInsertedDocs([id]));

    const result = await bulkIngestTelemetry([baseItem(id)]);

    expect(result.insertedCount).toBe(1);
    expect(result.insertedIds).toEqual(['inserted-id-1']);
  });

  it('passes all doc fields to insertMany', async () => {
    const shipmentId = new Types.ObjectId().toHexString();
    const item = {
      shipmentId,
      temperature: 30.5,
      humidity: 60,
      latitude: 6.5,
      longitude: 3.4,
      batteryLevel: 75,
      timestamp: new Date('2026-06-15T10:00:00Z'),
      sensorId: 'sensor-abc',
    };
    mockShipmentFind.mockResolvedValue([]);
    mockInsertMany.mockResolvedValue(makeInsertedDocs([shipmentId]));

    await bulkIngestTelemetry([item]);

    const [docs] = mockInsertMany.mock.calls[0] as [Record<string, unknown>[]];
    const doc = docs[0];
    expect(doc.shipmentId).toBe(shipmentId);
    expect(doc.temperature).toBe(30.5);
    expect(doc.sensorId).toBe('sensor-abc');
    expect(doc.anchorStatus).toBe('PENDING_ANCHOR');
  });
});

// ── Sensor preload ($in query) ────────────────────────────────────────────────

describe('bulkIngestTelemetry — single $in sensor preload', () => {
  it('issues exactly one Shipment.find call regardless of how many unique sensorIds appear', async () => {
    const ship1 = makeShipmentDoc('sensor-1');
    const ship2 = makeShipmentDoc('sensor-2');
    const id1 = ship1._id.toString();
    const id2 = ship2._id.toString();

    mockShipmentFind.mockResolvedValue([ship1, ship2]);
    mockInsertMany.mockResolvedValue(makeInsertedDocs([id1, id2]));

    await bulkIngestTelemetry([sensorItem('sensor-1'), sensorItem('sensor-2')]);

    expect(mockShipmentFind).toHaveBeenCalledTimes(1);
    const [filter] = mockShipmentFind.mock.calls[0] as [Record<string, unknown>];
    expect((filter['offChainMetadata.sensorId'] as Record<string, unknown>).$in).toEqual(
      expect.arrayContaining(['sensor-1', 'sensor-2'])
    );
  });

  it('deduplicates repeated sensorIds before the $in query', async () => {
    const ship = makeShipmentDoc('sensor-dup');
    const id = ship._id.toString();

    mockShipmentFind.mockResolvedValue([ship]);
    mockInsertMany.mockResolvedValue(makeInsertedDocs([id, id]));

    await bulkIngestTelemetry([sensorItem('sensor-dup'), sensorItem('sensor-dup')]);

    expect(mockShipmentFind).toHaveBeenCalledTimes(1);
    const [filter] = mockShipmentFind.mock.calls[0] as [Record<string, unknown>];
    const inArr = (filter['offChainMetadata.sensorId'] as Record<string, unknown[]>).$in;
    // Deduplicated — only one entry
    expect(inArr).toHaveLength(1);
    expect(inArr[0]).toBe('sensor-dup');
  });

  it('skips the Shipment.find call entirely when all items carry explicit shipmentIds', async () => {
    const id = new Types.ObjectId().toHexString();
    mockShipmentFind.mockResolvedValue([]);
    mockInsertMany.mockResolvedValue(makeInsertedDocs([id]));

    await bulkIngestTelemetry([baseItem(id)]);

    expect(mockShipmentFind).not.toHaveBeenCalled();
  });
});

// ── Partial invalid sensor handling ──────────────────────────────────────────

describe('bulkIngestTelemetry — partial invalid sensor handling', () => {
  it('throws AppError 404 when a sensorId resolves to no active shipment', async () => {
    // sensor-missing returns no matching shipment
    mockShipmentFind.mockResolvedValue([]);

    await expect(bulkIngestTelemetry([sensorItem('sensor-missing')])).rejects.toMatchObject({
      statusCode: 404,
      code: 'ERR_NOT_FOUND',
    });
    // insertMany must NOT have been called — we reject before persisting
    expect(mockInsertMany).not.toHaveBeenCalled();
  });

  it('throws AppError 404 naming the unresolvable sensorId', async () => {
    mockShipmentFind.mockResolvedValue([]);

    await expect(bulkIngestTelemetry([sensorItem('ghost-sensor')])).rejects.toMatchObject({
      message: expect.stringContaining('ghost-sensor'),
    });
  });

  it('throws AppError 400 when an item has neither shipmentId nor sensorId', async () => {
    mockShipmentFind.mockResolvedValue([]);

    const badItem = {
      temperature: 20,
      humidity: 50,
      latitude: 0,
      longitude: 0,
      batteryLevel: 100,
      timestamp: new Date(),
    };

    await expect(
      bulkIngestTelemetry([badItem as Parameters<typeof bulkIngestTelemetry>[0][number]])
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(mockInsertMany).not.toHaveBeenCalled();
  });

  it('succeeds when only some items use sensorId and those sensors resolve correctly', async () => {
    const explicitId = new Types.ObjectId().toHexString();
    const sensorShip = makeShipmentDoc('sensor-ok');
    const sensorId = sensorShip._id.toString();

    mockShipmentFind.mockResolvedValue([sensorShip]);
    mockInsertMany.mockResolvedValue(makeInsertedDocs([explicitId, sensorId]));

    const result = await bulkIngestTelemetry([
      baseItem(explicitId),
      sensorItem('sensor-ok'),
    ]);

    expect(result.insertedCount).toBe(2);
  });
});

// ── Deduplicated ETA cache invalidation ──────────────────────────────────────

describe('bulkIngestTelemetry — deduplicated ETA cache invalidation', () => {
  it('calls invalidateShipmentEtaCache once per unique shipmentId even when multiple items share it', async () => {
    const sharedId = new Types.ObjectId().toHexString();
    const otherId = new Types.ObjectId().toHexString();

    mockShipmentFind.mockResolvedValue([]);
    // Three items: two share sharedId, one has otherId
    mockInsertMany.mockResolvedValue(makeInsertedDocs([sharedId, sharedId, otherId]));

    await bulkIngestTelemetry([
      baseItem(sharedId),
      baseItem(sharedId),
      baseItem(otherId),
    ]);

    // Only 2 unique shipmentIds → 2 cache invalidations
    expect(mockInvalidateCache).toHaveBeenCalledTimes(2);
    const calledWith = mockInvalidateCache.mock.calls.map(c => (c as [string])[0]);
    expect(calledWith).toContain(sharedId);
    expect(calledWith).toContain(otherId);
  });

  it('calls invalidateShipmentEtaCache once for a single unique shipmentId', async () => {
    const id = new Types.ObjectId().toHexString();
    mockShipmentFind.mockResolvedValue([]);
    mockInsertMany.mockResolvedValue(makeInsertedDocs([id]));

    await bulkIngestTelemetry([baseItem(id)]);

    expect(mockInvalidateCache).toHaveBeenCalledTimes(1);
    expect(mockInvalidateCache).toHaveBeenCalledWith(id);
  });

  it('calls invalidateShipmentEtaCache for every distinct shipmentId', async () => {
    const ids = Array.from({ length: 5 }, () => new Types.ObjectId().toHexString());
    mockShipmentFind.mockResolvedValue([]);
    mockInsertMany.mockResolvedValue(makeInsertedDocs(ids));

    await bulkIngestTelemetry(ids.map(id => baseItem(id)));

    expect(mockInvalidateCache).toHaveBeenCalledTimes(5);
  });
});

// ── Anchor job dispatch ───────────────────────────────────────────────────────

describe('bulkIngestTelemetry — anchor job dispatch', () => {
  it('dispatches one anchor job per inserted record', async () => {
    const id1 = new Types.ObjectId().toHexString();
    const id2 = new Types.ObjectId().toHexString();
    mockShipmentFind.mockResolvedValue([]);
    mockInsertMany.mockResolvedValue(makeInsertedDocs([id1, id2]));

    await bulkIngestTelemetry([baseItem(id1), baseItem(id2)]);

    expect(mockPushAnchorJob).toHaveBeenCalledTimes(2);
  });
});

// ── AppError identity ─────────────────────────────────────────────────────────

describe('bulkIngestTelemetry — error types', () => {
  it('throws an AppError instance (not a bare Error) on sensor lookup failure', async () => {
    mockShipmentFind.mockResolvedValue([]);

    try {
      await bulkIngestTelemetry([sensorItem('no-match')]);
      throw new Error('Expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
    }
  });
});
