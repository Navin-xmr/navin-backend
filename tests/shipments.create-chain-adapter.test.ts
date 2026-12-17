/**
 * #997 — createShipmentService writes shipment + outbox atomically and never
 * calls the chain adapter on the request path. The worker owns submission.
 * The legacy `stellar.service.ts` was retired in #1082; the guard in
 * tests/stellar.service.retired.test.ts keeps it from coming back.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import { Types } from 'mongoose';
import {
  createChainAdapterMock,
  createChainFactoryMock,
  createSocketIoMock,
} from './helpers/mocks.js';

const CREATED_AT = new Date('2026-10-01T12:00:00.000Z');

const saveMock = jest.fn<() => Promise<unknown>>();

class ShipmentDocMock {
  _id = new Types.ObjectId();
  createdAt = CREATED_AT;
  trackingNumber!: string;
  origin!: string;
  destination!: string;
  stellarTokenId?: string;
  stellarTxHash?: string;
  chainOutbox?: {
    status: string;
    idempotencyKey: string;
    attempts: number;
    availableAt: Date;
  };
  save = saveMock;

  constructor(data: Record<string, unknown>) {
    Object.assign(this, data);
  }
}

jest.resetModules();

await jest.unstable_mockModule('../src/modules/shipments/shipments.model.js', () => ({
  Shipment: ShipmentDocMock,
  ShipmentStatus: {
    CREATED: 'CREATED',
    PICKUP_CONFIRMED: 'PICKUP_CONFIRMED',
    IN_TRANSIT: 'IN_TRANSIT',
    CUSTOMS_CLEARED: 'CUSTOMS_CLEARED',
    OUT_FOR_DELIVERY: 'OUT_FOR_DELIVERY',
    DELIVERED: 'DELIVERED',
    SETTLEMENT_INITIATED: 'SETTLEMENT_INITIATED',
    SETTLEMENT_COMPLETED: 'SETTLEMENT_COMPLETED',
    CANCELLED: 'CANCELLED',
  },
}));

await jest.unstable_mockModule('../src/modules/users/users.model.js', () => ({
  UserModel: { findById: jest.fn() },
}));

await jest.unstable_mockModule('../src/infra/socket/io.js', () => createSocketIoMock());

const auditLogMock = jest.fn();
await jest.unstable_mockModule('../src/shared/utils/auditLog.js', () => ({
  auditLog: auditLogMock,
}));

await jest.unstable_mockModule('../src/modules/analytics/analytics.cache.js', () => ({
  invalidateAnalyticsPerformanceCache: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
}));

await jest.unstable_mockModule('../src/modules/shipments/shipmentsEta.cache.js', () => ({
  invalidateShipmentEtaCache: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
  readShipmentEtaCache: jest.fn<() => Promise<null>>().mockResolvedValue(null),
  writeShipmentEtaCache: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
}));

await jest.unstable_mockModule('../src/modules/ledger/ledger.service.js', () => ({
  createLedgerBlockService: jest.fn(),
  getLedgerBlocksService: jest.fn(),
  getLedgerBlockByIdService: jest.fn(),
  getLedgerBlockVerificationService: jest.fn(),
}));

await jest.unstable_mockModule('../src/modules/payments/payments.repo.js', () => ({
  getPaymentByShipmentId: jest.fn<() => Promise<null>>().mockResolvedValue(null),
  updatePaymentStatus: jest.fn(),
}));

const chainAdapter = createChainAdapterMock();
const chainFactory = createChainFactoryMock(chainAdapter);
await jest.unstable_mockModule('../src/services/chain/factory.js', () => chainFactory);

const { createShipmentService } = await import('../src/modules/shipments/shipments.service.js');

const input = {
  trackingNumber: 'NVN-123456',
  origin: 'Lagos',
  destination: 'Accra',
  actorUserId: new Types.ObjectId().toHexString(),
};

describe('createShipmentService — transactional outbox (#997)', () => {
  beforeEach(() => {
    saveMock.mockReset();
    saveMock.mockResolvedValue(undefined);
    chainAdapter.anchorEvent.mockClear();
    auditLogMock.mockClear();
  });

  it('persists shipment and pending outbox in one atomic save, without a chain call', async () => {
    const shipment = (await createShipmentService(input)) as unknown as ShipmentDocMock;

    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(chainFactory.getChainAdapter).not.toHaveBeenCalled();
    expect(chainAdapter.anchorEvent).not.toHaveBeenCalled();
    expect(shipment.chainOutbox).toMatchObject({
      status: 'pending_chain',
      attempts: 0,
    });
    expect(shipment.chainOutbox?.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);
    expect(shipment.stellarTxHash).toBeUndefined();
  });

  it('keeps the outbox durable when the chain is unavailable (no orphan row)', async () => {
    chainAdapter.anchorEvent.mockRejectedValueOnce(new Error('chain unavailable'));

    const shipment = (await createShipmentService(input)) as unknown as ShipmentDocMock;

    // Chain adapter is not on the request path: a chain outage cannot leave a
    // persisted shipment without its outbox entry.
    expect(chainAdapter.anchorEvent).not.toHaveBeenCalled();
    expect(shipment.trackingNumber).toBe(input.trackingNumber);
    expect(shipment.chainOutbox?.status).toBe('pending_chain');
    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(auditLogMock).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'SHIPMENT_CREATED', resourceId: shipment._id.toString() })
    );
  });
});

describe('createShipmentService — field allowlist (#1141)', () => {
  beforeEach(() => {
    saveMock.mockReset();
    saveMock.mockResolvedValue(undefined);
  });

  it('persists only the allowlisted fields and ignores privileged ones', async () => {
    const enterpriseId = new Types.ObjectId().toHexString();
    const logisticsId = new Types.ObjectId().toHexString();
    const injected = {
      ...input,
      enterpriseId,
      logisticsId,
      offChainMetadata: { carrier: 'DHL' },
      status: 'DELIVERED',
      deletedAt: new Date('2020-01-01'),
      stellarTxHash: 'forged-tx-hash',
      stellarTokenId: 'forged-token',
      chainOutbox: {
        status: 'anchored',
        idempotencyKey: 'attacker-key',
        attempts: 99,
        availableAt: new Date('2099-01-01'),
      },
      milestones: [{ name: 'forged', timestamp: new Date() }],
    };

    const shipment = (await createShipmentService(
      injected as Parameters<typeof createShipmentService>[0]
    )) as unknown as ShipmentDocMock & Record<string, unknown>;

    expect(shipment).toMatchObject({
      trackingNumber: input.trackingNumber,
      origin: input.origin,
      destination: input.destination,
      enterpriseId,
      logisticsId,
      offChainMetadata: { carrier: 'DHL' },
    });
    expect(shipment.status).toBeUndefined();
    expect(shipment.deletedAt).toBeUndefined();
    expect(shipment.stellarTxHash).toBeUndefined();
    expect(shipment.stellarTokenId).toBeUndefined();
    expect(shipment.milestones).toBeUndefined();
    expect(shipment.actorUserId).toBeUndefined();
    expect(shipment.chainOutbox).toMatchObject({ status: 'pending_chain', attempts: 0 });
    expect(shipment.chainOutbox?.idempotencyKey).not.toBe('attacker-key');
  });
});
