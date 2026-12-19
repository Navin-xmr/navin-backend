import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { Types } from 'mongoose';
import {
  confirmAnchoredTelemetry,
  type LedgerLookup,
} from '../src/modules/telemetry/telemetry.confirmation.js';
import { Telemetry, TelemetryAnchorStatus } from '../src/modules/telemetry/telemetry.model.js';
import { PaymentModel, PaymentStatus } from '../src/modules/payments/payments.model.js';
import type { ChainAdapter } from '../src/services/chain/types.js';
import { updatePendingConfirmations } from '../src/workers/stellar-indexer.worker.js';

describe('batched confirmation loops (#1156)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('deduplicates repeated txHash RPC lookups, bounds concurrency, and bulk-writes telemetry updates', async () => {
    const candidates = [
      { _id: new Types.ObjectId(), stellarTxHash: 'tx-shared-1' },
      { _id: new Types.ObjectId(), stellarTxHash: 'tx-shared-1' },
      { _id: new Types.ObjectId(), stellarTxHash: 'tx-shared-1' },
      { _id: new Types.ObjectId(), stellarTxHash: 'tx-fail' },
      { _id: new Types.ObjectId(), stellarTxHash: 'tx-pending' },
      { _id: new Types.ObjectId(), stellarTxHash: 'tx-ok-2' },
    ];

    const lean = jest.fn<() => Promise<typeof candidates>>().mockResolvedValue(candidates);
    const select = jest.fn(() => ({ lean }));
    const limit = jest.fn(() => ({ select }));
    const sort = jest.fn(() => ({ limit }));
    jest
      .spyOn(Telemetry, 'find')
      .mockReturnValue({ sort } as unknown as ReturnType<typeof Telemetry.find>);

    const bulkWriteSpy = jest
      .spyOn(Telemetry, 'bulkWrite')
      .mockResolvedValue({ modifiedCount: 4 } as never);
    const updateOneSpy = jest.spyOn(Telemetry, 'updateOne');

    let inFlight = 0;
    let maxInFlight = 0;
    const getTransactionLedger = jest.fn(async (txHash: string) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise(resolve => setTimeout(resolve, 10));
      inFlight -= 1;
      if (txHash === 'tx-fail') throw new Error('rpc timeout');
      if (txHash === 'tx-pending') return 99; // depth 2 < 3
      return 90; // depth 11 >= 3
    });
    const lookup: LedgerLookup = {
      getLatestLedger: jest.fn(async () => 100),
      getTransactionLedger,
    };

    const summary = await confirmAnchoredTelemetry(lookup, {
      limit: 50,
      minDepth: 3,
      concurrency: 2,
    });

    expect(limit).toHaveBeenCalledWith(50);
    // 6 records but only 4 unique txHashes -> exactly 4 RPC calls
    expect(getTransactionLedger).toHaveBeenCalledTimes(4);
    expect(maxInFlight).toBeLessThanOrEqual(2);
    expect(maxInFlight).toBe(2);
    expect(updateOneSpy).not.toHaveBeenCalled();
    expect(bulkWriteSpy).toHaveBeenCalledTimes(1);
    expect(summary).toEqual({ checked: 6, verified: 4, pending: 1, errors: 1 });
  });

  it('bounds batch size, deduplicates ledger RPC calls, and isolates errors in updatePendingConfirmations', async () => {
    const payments = [
      {
        _id: new Types.ObjectId(),
        shipmentId: new Types.ObjectId(),
        status: PaymentStatus.RELEASED,
        amount: 100,
        stellarTxHash: 'pay-tx-1',
        stellarTxLedger: 500,
      },
      {
        _id: new Types.ObjectId(),
        shipmentId: new Types.ObjectId(),
        status: PaymentStatus.RELEASED,
        amount: 200,
        stellarTxHash: 'pay-tx-2',
        stellarTxLedger: 500, // duplicate ledger
      },
      {
        _id: new Types.ObjectId(),
        shipmentId: new Types.ObjectId(),
        status: PaymentStatus.RELEASED,
        amount: 300,
        stellarTxHash: 'pay-tx-err',
        stellarTxLedger: 501, // RPC error
      },
    ];
    const telemetry = [
      {
        _id: new Types.ObjectId(),
        stellarTxHash: 'tel-tx-1',
        stellarTxLedger: 500, // shared with payments
      },
      {
        _id: new Types.ObjectId(),
        stellarTxHash: 'tel-tx-2',
        stellarTxLedger: 502,
      },
    ];

    const payLean = jest.fn<() => Promise<typeof payments>>().mockResolvedValue(payments);
    const payLimit = jest.fn(() => ({ lean: payLean }));
    jest
      .spyOn(PaymentModel, 'find')
      .mockReturnValue({ limit: payLimit } as unknown as ReturnType<typeof PaymentModel.find>);

    const telLean = jest.fn<() => Promise<typeof telemetry>>().mockResolvedValue(telemetry);
    const telLimit = jest.fn(() => ({ lean: telLean }));
    jest
      .spyOn(Telemetry, 'find')
      .mockReturnValue({ limit: telLimit } as unknown as ReturnType<typeof Telemetry.find>);

    const payBulkSpy = jest.spyOn(PaymentModel, 'bulkWrite').mockResolvedValue({} as never);
    const telBulkSpy = jest.spyOn(Telemetry, 'bulkWrite').mockResolvedValue({} as never);

    const getConfirmationCount = jest.fn(async (ledger: number) => {
      if (ledger === 501) throw new Error('temporary rpc failure');
      return ledger === 500 ? 5 : 1;
    });
    const adapter = { getConfirmationCount } as unknown as ChainAdapter;

    await updatePendingConfirmations(adapter, { batchSize: 25, concurrency: 2 });

    expect(payLimit).toHaveBeenCalledWith(25);
    expect(telLimit).toHaveBeenCalledWith(25);
    // Only 3 distinct ledgers (500, 501, 502) across 5 records
    expect(getConfirmationCount).toHaveBeenCalledTimes(3);
    expect(payBulkSpy).toHaveBeenCalledTimes(1);
    expect(telBulkSpy).toHaveBeenCalledTimes(1);

    const [payOps] = payBulkSpy.mock.calls[0] as [Array<Record<string, unknown>>];
    expect(payOps).toHaveLength(2); // ledger 501 failed and was safely skipped

    const [telOps] = telBulkSpy.mock.calls[0] as [
      Array<{ updateOne: { update: { $set: Record<string, unknown> } } }>,
    ];
    expect(telOps).toHaveLength(2);
    expect(telOps[0].updateOne.update.$set.anchorStatus).toBe(TelemetryAnchorStatus.VERIFIED);
    expect(telOps[1].updateOne.update.$set.anchorStatus).toBeUndefined();
  });
});
