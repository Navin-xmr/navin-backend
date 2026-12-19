/** #1004 — anchor metadata on the mapping, and the report-only-first backfill. */
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { Types } from 'mongoose';

const ID = new Types.ObjectId();
const lookup = { shipmentId: ID.toString(), network: 'testnet' } as const;
const at = new Date('2026-01-02T00:00:00.000Z');

describe('recordShipmentChainAnchor', () => {
  const findOneAndUpdate = jest.fn<(...a: unknown[]) => unknown>();
  const findOne = jest.fn<(...a: unknown[]) => unknown>();
  const lean = <T>(v: T) => ({ lean: async () => v });

  async function load() {
    jest.resetModules();
    await jest.unstable_mockModule('../src/modules/shipments/shipmentChainId.model.js', () => ({
      ShipmentChainId: { findOneAndUpdate, findOne },
    }));
    await jest.unstable_mockModule(
      '../src/modules/shipments/shipmentChainIdSequence.model.js',
      () => ({
        ShipmentChainIdSequence: {},
      })
    );
    await jest.unstable_mockModule('../src/modules/shipments/shipments.model.js', () => ({
      Shipment: {},
    }));
    return import('../src/modules/shipments/shipmentChainId.repo.js');
  }
  beforeEach(() => {
    findOneAndUpdate.mockReset();
    findOne.mockReset();
  });

  it('writes metadata only to a mapping that has none (first anchor wins)', async () => {
    findOneAndUpdate.mockReturnValue(
      lean({
        shipmentId: ID,
        chainShipmentId: '7',
        network: 'testnet',
        createdAt: at,
        txHash: 'h',
        ledger: 3,
        contractId: 'C',
      })
    );
    const repo = await load();
    const m = await repo.recordShipmentChainAnchor(lookup, {
      txHash: 'h',
      ledger: 3,
      contractId: 'C',
    });
    expect(m).toMatchObject({ chainShipmentId: '7', txHash: 'h', ledger: 3, contractId: 'C' });
    expect(findOneAndUpdate.mock.calls[0]![0]).toMatchObject({ txHash: { $exists: false } });
  });

  it('returns the existing mapping unchanged on replay', async () => {
    findOneAndUpdate.mockReturnValue(lean(null));
    findOne.mockReturnValue(
      lean({
        shipmentId: ID,
        chainShipmentId: '7',
        network: 'testnet',
        createdAt: at,
        txHash: 'first',
        ledger: 1,
      })
    );
    const repo = await load();
    expect(
      (await repo.recordShipmentChainAnchor(lookup, { txHash: 'second', ledger: 2 })).txHash
    ).toBe('first');
  });

  it('rejects when no mapping exists', async () => {
    findOneAndUpdate.mockReturnValue(lean(null));
    findOne.mockReturnValue(lean(null));
    const repo = await load();
    await expect(
      repo.recordShipmentChainAnchor(lookup, { txHash: 'h', ledger: 1 })
    ).rejects.toMatchObject({
      statusCode: 404,
    });
  });
});

describe('backfillShipmentChainIds', () => {
  const read = jest.fn<(...a: unknown[]) => Promise<unknown>>();
  const allocate = jest.fn<(...a: unknown[]) => Promise<unknown>>();
  const recordAnchor = jest.fn<(...a: unknown[]) => Promise<unknown>>();
  const other = new Types.ObjectId();

  async function load() {
    jest.resetModules();
    const rows = [
      { _id: ID, chainOutbox: { status: 'anchored', txHash: 'tx1', ledger: 10 } },
      { _id: other, chainOutbox: { status: 'anchored', txHash: 'tx2', ledger: 11 } },
    ];
    await jest.unstable_mockModule('../src/modules/shipments/shipments.model.js', () => ({
      Shipment: {
        find: () => ({
          select: () => ({
            sort: () => ({
              lean: () => ({
                cursor: () =>
                  (async function* () {
                    yield* rows;
                  })(),
              }),
            }),
          }),
        }),
      },
    }));
    await jest.unstable_mockModule('../src/modules/shipments/shipmentChainId.repo.js', () => ({
      shipmentChainIdRepository: { read, allocate, recordAnchor },
    }));
    await jest.unstable_mockModule('../src/infra/mongo/connection.js', () => ({
      connectMongo: jest.fn(),
      disconnectMongo: jest.fn(),
    }));
    return import('../src/scripts/backfillShipmentChainIds.js');
  }
  beforeEach(() => {
    read.mockReset();
    allocate.mockReset();
    recordAnchor.mockReset();
    // first shipment unmapped, second already fully mapped
    read.mockImplementation(async (l: unknown) =>
      (l as { shipmentId: string }).shipmentId === ID.toString() ? null : { txHash: 'x', ledger: 1 }
    );
  });

  it('report mode lists what would change and writes nothing', async () => {
    const { backfillShipmentChainIds } = await load();
    const s = await backfillShipmentChainIds({ apply: false, network: 'testnet' });
    expect(s).toMatchObject({ mode: 'report', scanned: 2, alreadyMapped: 1, toMap: 1, failed: 0 });
    expect(s.shipmentIds).toEqual([ID.toString()]);
    expect(allocate).not.toHaveBeenCalled();
    expect(recordAnchor).not.toHaveBeenCalled();
  });

  it('apply mode allocates and records the outbox anchor, counting failures', async () => {
    const { backfillShipmentChainIds } = await load();
    const s = await backfillShipmentChainIds({ apply: true, network: 'testnet' });
    expect(allocate).toHaveBeenCalledTimes(1);
    expect(recordAnchor).toHaveBeenCalledWith(
      expect.objectContaining({ shipmentId: ID.toString() }),
      expect.objectContaining({ txHash: 'tx1', ledger: 10 })
    );
    expect(s.failed).toBe(0);

    allocate.mockRejectedValueOnce(new Error('dup'));
    expect((await backfillShipmentChainIds({ apply: true, network: 'testnet' })).failed).toBe(1);
  });
});
