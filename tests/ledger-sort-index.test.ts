import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { Types } from 'mongoose';
import { LedgerBlock } from '../src/modules/ledger/ledger.model.js';
import { getLedgerBlocks } from '../src/modules/ledger/ledger.repo.js';

describe('LedgerBlock global sort index and cursor pagination (#1162)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('defines a { createdAt: -1, _id: -1 } compound index on LedgerBlock schema', () => {
    const indexKeys = LedgerBlock.schema.indexes().map(([keys]) => keys);
    expect(indexKeys).toContainEqual({ createdAt: -1, _id: -1 });
  });

  it('uses { createdAt: -1, _id: -1 } sort, lean(), and stable cursor pagination in getLedgerBlocks', async () => {
    const id1 = new Types.ObjectId();
    const id2 = new Types.ObjectId();
    const id3 = new Types.ObjectId();
    const rows = [
      { _id: id3, createdAt: new Date('2026-12-19T12:00:00Z'), blockNumber: 3 },
      { _id: id2, createdAt: new Date('2026-12-19T11:00:00Z'), blockNumber: 2 },
      { _id: id1, createdAt: new Date('2026-12-19T10:00:00Z'), blockNumber: 1 },
    ];

    const lean = jest.fn<() => Promise<typeof rows>>().mockResolvedValue(rows);
    const limit = jest.fn(() => ({ lean }));
    const sort = jest.fn(() => ({ limit }));
    const findSpy = jest
      .spyOn(LedgerBlock, 'find')
      .mockReturnValue({ sort } as unknown as ReturnType<typeof LedgerBlock.find>);
    jest.spyOn(LedgerBlock, 'countDocuments').mockResolvedValue(3 as never);

    const page = await getLedgerBlocks({ limit: 2, cursor: id3.toString() });

    expect(findSpy).toHaveBeenCalledWith({ _id: { $lt: id3 } });
    expect(sort).toHaveBeenCalledWith({ createdAt: -1, _id: -1 });
    expect(limit).toHaveBeenCalledWith(3);
    expect(lean).toHaveBeenCalledTimes(1);
    expect(page.total).toBe(3);
    expect(page.hasMore).toBe(true);
    expect(page.data).toHaveLength(2);
    expect(page.data.map(b => String(b._id))).toEqual([id3.toString(), id2.toString()]);
    expect(page.nextCursor).toBe(id2.toString());
  });
});
