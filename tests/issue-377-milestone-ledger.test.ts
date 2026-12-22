import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import { createChainAdapterMock, createChainFactoryMock } from './helpers/mocks.js';

const createLedgerBlockMock = jest.fn<(...args: unknown[]) => Promise<unknown>>();

await jest.unstable_mockModule('../src/modules/ledger/ledger.service.js', () => ({
  createLedgerBlockService: createLedgerBlockMock,
  getLedgerBlocksService: jest.fn(),
  getLedgerBlockByIdService: jest.fn(),
}));

const mockSave = jest.fn<() => Promise<unknown>>();
let mockShipmentDoc: Record<string, unknown> = {};

const findByIdMock = jest.fn<(...args: unknown[]) => Promise<unknown>>();

const findByIdAndUpdateMock = jest.fn<(...args: unknown[]) => Promise<unknown>>();

jest.unstable_mockModule('../src/modules/shipments/shipments.model.js', () => ({
  Shipment: {
    findById: findByIdMock,
    findByIdAndUpdate: findByIdAndUpdateMock,
  },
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

jest.unstable_mockModule('../src/modules/users/users.model.js', () => ({
  UserModel: {
    findById: jest.fn<(...args: unknown[]) => unknown>().mockReturnValue({
      select: jest.fn<(...args: unknown[]) => unknown>().mockReturnValue({
        lean: jest.fn<() => Promise<null>>().mockResolvedValue(null),
      }),
    }),
  },
}));

jest.unstable_mockModule('../src/infra/socket/io.js', () => ({
  emitStatusUpdate: jest.fn(),
  emitPaymentStatusChange: jest.fn(),
}));

jest.unstable_mockModule('../src/shared/utils/auditLog.js', () => ({
  auditLog: jest.fn(),
}));

const pushStellarProofAnchorJobMock = jest
  .fn<(...args: unknown[]) => Promise<void>>()
  .mockResolvedValue(undefined);

jest.unstable_mockModule('../src/infra/redis/queue.js', () => ({
  pushAlertJob: jest.fn(),
  pushStellarAnchorJob: jest.fn(),
  pushStellarProofAnchorJob: pushStellarProofAnchorJobMock,
  getTransactionQueue: jest.fn(),
  getRedisClient: jest.fn(),
}));

jest.unstable_mockModule('../src/shared/cache/analyticsCache.js', () => ({
  invalidateAnalyticsPerformanceCache: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
}));

jest.unstable_mockModule('../src/modules/shipments/shipmentsEta.cache.js', () => ({
  invalidateShipmentEtaCache: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
  readShipmentEtaCache: jest.fn<() => Promise<null>>().mockResolvedValue(null),
  writeShipmentEtaCache: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
}));

jest.unstable_mockModule('../src/modules/shipments/chainShipmentMapping.repo.js', () => ({
  chainShipmentMappingRepository: {
    read: jest.fn<() => Promise<null>>().mockResolvedValue(null),
    allocate: jest.fn(),
    recordAnchor: jest.fn(),
  },
}));

const chainAdapter = createChainAdapterMock();
jest.unstable_mockModule('../src/services/chain/factory.js', () =>
  createChainFactoryMock(chainAdapter)
);

jest.unstable_mockModule('../src/modules/payments/payments.repo.js', () => ({
  getPaymentByShipmentId: jest.fn<() => Promise<null>>().mockResolvedValue(null),
  updatePaymentStatus: jest.fn(),
}));

const { updateShipmentStatusService, uploadShipmentProofService } =
  await import('../src/modules/shipments/shipments.service.js');

const { multerFile } = await import('./fixtures/factories.js');
const { generateDataHash } = await import('../src/shared/utils/crypto.js');

/** First createLedgerBlockService call matching `event` (eventType or milestoneEvent). */
function ledgerCallFor(event: string): Record<string, unknown> | undefined {
  return createLedgerBlockMock.mock.calls
    .map(([arg]) => arg as Record<string, unknown>)
    .find(arg => arg.eventType === event || arg.milestoneEvent === event);
}

/**
 * Verifier contract: canonicalPayload is stored top-level (not in metadata)
 * and hashes to dataHash, so GET /ledger/blocks/:id/verification can serve it.
 */
function expectVerifiableCanonicalPayload(block: Record<string, unknown> | undefined) {
  expect(block).toBeDefined();
  expect(block?.canonicalPayload).toEqual(expect.any(Object));
  expect(generateDataHash(block?.canonicalPayload)).toBe(block?.dataHash);
  expect(block?.metadata).not.toHaveProperty('canonical');
}

describe('Ledger block creation on lifecycle events', () => {
  beforeEach(() => {
    createLedgerBlockMock.mockReset();
    createLedgerBlockMock.mockResolvedValue({
      _id: 'ledger-1',
      shipmentId: 'ship-1',
      eventType: 'CREATED',
      createdAt: new Date(),
    });
    findByIdAndUpdateMock.mockReset();
    findByIdAndUpdateMock.mockResolvedValue({
      _id: 'ship-1',
      trackingNumber: 'TRK-1',
      stellarTxHash: 'tx123',
    });
  });

  it('status change creates a ledger block', async () => {
    const now = new Date();
    mockShipmentDoc = {
      _id: 'ship-1',
      status: 'CREATED',
      milestones: [],
      updatedAt: now,
      save: mockSave.mockImplementation(async function (this: Record<string, unknown>) {
        this.status = 'IN_TRANSIT';
        (this.milestones as unknown[]).push({
          name: 'IN_TRANSIT',
          timestamp: now,
          description: 'Status changed to IN_TRANSIT',
        });
        return this;
      }),
    };

    findByIdMock.mockResolvedValue(mockShipmentDoc);

    const result = await updateShipmentStatusService('ship-1', 'IN_TRANSIT' as never, {
      userId: 'user-1',
    });

    expect(result).toBeTruthy();
    expect(createLedgerBlockMock).toHaveBeenCalledWith(
      expect.objectContaining({
        shipmentId: 'ship-1',
        milestoneEvent: 'IN_TRANSIT',
        dataHash: expect.stringMatching(/^[0-9a-f]{64}$/),
        actor: 'user-1',
      })
    );
    expectVerifiableCanonicalPayload(ledgerCallFor('IN_TRANSIT'));
  });

  it('status-change ledger block carries no transactionHash (simulated placeholder, not stale creation tx)', async () => {
    // Regression test for #663: status blocks must NOT cite shipment.stellarTxHash
    // (the tokenization tx from creation), because that hash has nothing to do with
    // a status update.  The block should carry no txHash and metadata.simulated===true
    // until per-event Soroban anchoring lands.
    const now = new Date();
    mockShipmentDoc = {
      _id: 'ship-2',
      status: 'CREATED',
      // Deliberately set stellarTxHash to verify it is NOT forwarded to the ledger.
      stellarTxHash: 'stale-creation-tx-should-never-appear-in-status-block',
      milestones: [],
      updatedAt: now,
      save: mockSave.mockImplementation(async function (this: Record<string, unknown>) {
        this.status = 'IN_TRANSIT';
        (this.milestones as unknown[]).push({
          name: 'IN_TRANSIT',
          timestamp: now,
          description: 'Status changed to IN_TRANSIT',
        });
        return this;
      }),
    };

    findByIdMock.mockResolvedValue(mockShipmentDoc);

    await updateShipmentStatusService('ship-2', 'IN_TRANSIT' as never, { userId: 'user-2' });

    expect(createLedgerBlockMock).toHaveBeenCalled();
    const callArg = createLedgerBlockMock.mock.calls.find(
      ([arg]) => (arg as Record<string, unknown>).shipmentId === 'ship-2'
    )?.[0] as Record<string, unknown> | undefined;

    expect(callArg).toBeDefined();
    // No transactionHash — must not carry the stale creation-time tx.
    expect(callArg).not.toHaveProperty('transactionHash');
    // metadata.simulated flag must be true so readers know anchoring is pending.
    expect(callArg?.metadata).toMatchObject({ simulated: true });
    // previousStatus must still be present for audit purposes.
    expect(callArg?.metadata).toMatchObject({ previousStatus: 'CREATED' });
  });

  it('proof upload queues a PROOF_SUBMITTED anchor job with a verifiable canonical payload', async () => {
    const mockFile = multerFile();

    findByIdMock.mockResolvedValue({
      _id: 'ship-1',
      stellarTxHash: 'tx123',
    });

    await uploadShipmentProofService('ship-1', mockFile, {
      recipientSignatureName: 'Jane Doe',
      notes: 'Delivered',
    });

    expect(pushStellarProofAnchorJobMock).toHaveBeenCalledWith(
      expect.objectContaining({
        shipmentId: 'ship-1',
        dataHash: expect.stringMatching(/^[0-9a-f]{64}$/),
        canonicalPayload: expect.objectContaining({
          shipmentId: 'ship-1',
          event: 'PROOF_SUBMITTED',
        }),
      })
    );
    const jobArg = pushStellarProofAnchorJobMock.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(generateDataHash(jobArg.canonicalPayload)).toBe(jobArg.dataHash);
  });

  it('settlement initiation creates a SETTLEMENT_INITIATED ledger block', async () => {
    const paymentsRepo = await import('../src/modules/payments/payments.repo.js');

    chainAdapter.releaseEscrow.mockResolvedValueOnce({
      txHash: 'stellar-tx-hash-abc',
      ledger: 1,
      simulated: true,
      paymentId: 'pay-1',
    });
    (
      paymentsRepo.getPaymentByShipmentId as jest.Mock<(...args: unknown[]) => Promise<unknown>>
    ).mockResolvedValue({
      _id: 'pay-1',
      shipmentId: 'ship-1',
      organizationId: 'org-1',
      amount: 100,
      tokenType: 'USDC',
      token: 'USDC',
      status: 'Escrowed',
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    (
      paymentsRepo.updatePaymentStatus as jest.Mock<(...args: unknown[]) => Promise<unknown>>
    ).mockResolvedValue({
      _id: 'pay-1',
      shipmentId: 'ship-1',
      organizationId: 'org-1',
      amount: 100,
      tokenType: 'USDC',
      token: 'USDC',
      status: 'Released',
      stellarTxHash: 'stellar-tx-hash-abc',
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const now = new Date();
    mockShipmentDoc = {
      _id: 'ship-1',
      status: 'OUT_FOR_DELIVERY',
      milestones: [],
      stellarTxHash: undefined,
      updatedAt: now,
      save: mockSave.mockImplementation(async function (this: Record<string, unknown>) {
        this.status = 'DELIVERED';
        (this.milestones as unknown[]).push({
          name: 'DELIVERED',
          timestamp: now,
          description: 'Status changed to DELIVERED',
        });
        return this;
      }),
    };

    findByIdMock.mockResolvedValue(mockShipmentDoc);

    const result = await updateShipmentStatusService('ship-1', 'DELIVERED' as never, {
      userId: 'user-1',
    });

    expect(result).toMatchObject({ simulated: true });
    expect(createLedgerBlockMock).toHaveBeenCalledWith(
      expect.objectContaining({
        shipmentId: 'ship-1',
        milestoneEvent: 'SETTLEMENT_INITIATED',
        transactionHash: 'stellar-tx-hash-abc',
        dataHash: expect.stringMatching(/^[0-9a-f]{64}$/),
        metadata: expect.objectContaining({ paymentId: 'pay-1', simulated: true }),
      })
    );
    const settlementBlock = ledgerCallFor('SETTLEMENT_INITIATED');
    expectVerifiableCanonicalPayload(settlementBlock);
    expect(settlementBlock?.canonicalPayload).toMatchObject({
      event: 'SETTLEMENT_INITIATED',
      shipmentId: 'ship-1',
      metadata: { paymentId: 'pay-1' },
    });
    expect(chainAdapter.releaseEscrow).toHaveBeenCalledWith({
      caller: 'GAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQDZ7H',
      shipment_id: 'ship-1',
    });
  });
});
