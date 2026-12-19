import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { LedgerBlock } from '../src/modules/ledger/ledger.model.js';
import type { ChainAdapter } from '../src/services/chain/types.js';
import {
  DEFAULT_REVERIFY_BATCH_SIZE,
  reverifyAnchoredBlocks,
} from '../src/workers/stellar-indexer.worker.js';

function mockFindChain(rows: Array<Record<string, unknown>>) {
  const lean = jest.fn<() => Promise<Array<Record<string, unknown>>>>().mockResolvedValue(rows);
  const limit = jest.fn(() => ({ lean }));
  const sort = jest.fn(() => ({ limit }));
  const findSpy = jest
    .spyOn(LedgerBlock, 'find')
    .mockReturnValue({ sort } as unknown as ReturnType<typeof LedgerBlock.find>);
  return { findSpy, sort, limit, lean };
}

describe('reverifyAnchoredBlocks (#1155)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('applies batch limit, sort, and lean() when querying unverified blocks', async () => {
    const { findSpy, sort, limit, lean } = mockFindChain([]);
    const bulkWriteSpy = jest.spyOn(LedgerBlock, 'bulkWrite').mockResolvedValue({} as never);
    const adapter = {
      getConfirmationCount: jest.fn<() => Promise<number>>(),
    } as unknown as ChainAdapter;

    const countDefault = await reverifyAnchoredBlocks(adapter, 3);
    expect(countDefault).toBe(0);
    expect(findSpy).toHaveBeenCalledWith({ verified: { $ne: true } });
    expect(sort).toHaveBeenCalledWith({ ledger: 1 });
    expect(limit).toHaveBeenCalledWith(DEFAULT_REVERIFY_BATCH_SIZE);
    expect(lean).toHaveBeenCalledTimes(1);
    expect(bulkWriteSpy).not.toHaveBeenCalled();

    await reverifyAnchoredBlocks(adapter, 3, { batchSize: 25 });
    expect(limit).toHaveBeenLastCalledWith(25);
  });

  it('runs RPC confirmation lookups with bounded concurrency and bulk-writes updates', async () => {
    const blocks = Array.from({ length: 10 }, (_, idx) => ({
      _id: `blk_${idx + 1}`,
      ledger: 1000 + idx,
      confirmations: idx === 9 ? 2 : 0,
      metadata: { eventName: 'anchor' },
    }));
    mockFindChain(blocks);
    const bulkWriteSpy = jest.spyOn(LedgerBlock, 'bulkWrite').mockResolvedValue({} as never);
    const updateOneSpy = jest.spyOn(LedgerBlock, 'updateOne');

    let inFlight = 0;
    let maxInFlight = 0;
    const adapter = {
      getConfirmationCount: jest.fn(async (ledger: number) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise(resolve => setTimeout(resolve, 10));
        inFlight -= 1;
        // Block 10 (ledger 1009) remains unchanged at 2 confirmations (< threshold 3)
        return ledger === 1009 ? 2 : 5;
      }),
    } as unknown as ChainAdapter;

    const reverified = await reverifyAnchoredBlocks(adapter, 3, { batchSize: 50, concurrency: 3 });

    expect(reverified).toBe(9);
    expect(maxInFlight).toBeLessThanOrEqual(3);
    expect(maxInFlight).toBe(3);
    expect(updateOneSpy).not.toHaveBeenCalled();
    expect(bulkWriteSpy).toHaveBeenCalledTimes(1);
    const [ops, writeOpts] = bulkWriteSpy.mock.calls[0] as [
      Array<Record<string, unknown>>,
      unknown,
    ];
    expect(ops).toHaveLength(9);
    expect(writeOpts).toEqual({ ordered: false });
  });

  it('isolates individual RPC lookup failures so remaining blocks still verify', async () => {
    const blocks = [
      { _id: 'blk_ok_1', ledger: 2001, confirmations: 0 },
      { _id: 'blk_fail', ledger: 2002, confirmations: 0 },
      { _id: 'blk_ok_2', ledger: 2003, confirmations: 1 },
      { _id: 'blk_regress', ledger: 2004, confirmations: 4 },
    ];
    mockFindChain(blocks);
    const bulkWriteSpy = jest.spyOn(LedgerBlock, 'bulkWrite').mockResolvedValue({} as never);

    const adapter = {
      getConfirmationCount: jest.fn(async (ledger: number) => {
        if (ledger === 2002) {
          throw new Error('RPC timeout');
        }
        if (ledger === 2004) {
          return 2; // lower than existing confirmations -> skipped
        }
        return 6;
      }),
    } as unknown as ChainAdapter;

    const reverified = await reverifyAnchoredBlocks(adapter, 3, { concurrency: 2 });

    expect(reverified).toBe(2);
    expect(bulkWriteSpy).toHaveBeenCalledTimes(1);
    const [ops] = bulkWriteSpy.mock.calls[0] as [
      Array<{
        updateOne: {
          filter: { _id: string };
          update: { $set: { confirmations: number; verified: boolean } };
        };
      }>,
    ];
    expect(ops).toEqual([
      {
        updateOne: {
          filter: { _id: 'blk_ok_1' },
          update: { $set: { confirmations: 6, verified: true } },
        },
      },
      {
        updateOne: {
          filter: { _id: 'blk_ok_2' },
          update: { $set: { confirmations: 6, verified: true } },
        },
      },
    ]);
  });

  it('defines supporting verified/ledger indexes on LedgerBlock schema', () => {
    const indexKeys = LedgerBlock.schema.indexes().map(([keys]) => keys);
    expect(indexKeys).toContainEqual({ verified: 1, ledger: 1 });
    expect(indexKeys).toContainEqual({ verified: 1, deletedAt: 1, ledger: 1 });
  });
});
