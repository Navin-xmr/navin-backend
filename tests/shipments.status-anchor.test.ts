/**
 * #1007 — status transitions anchored via update_status: the local matrix
 * mirrors the contract, a contract rejection is surfaced with its code, and a
 * rejection leaves the shipment document untouched.
 */
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { Types } from 'mongoose';

import { SHIPMENT_STATUSES, type ShipmentStatusName } from '../src/shared/types/chain.js';
import { AppError, ErrorCodes } from '../src/shared/http/errors.js';
import {
  CHAIN_STATUS_BY_SHIPMENT_STATUS,
  assertValidChainTransition,
  isValidChainTransition,
} from '../src/modules/shipments/shipmentChainStatus.js';
import { ShipmentStatus } from '../src/shared/types/shipment.js';

// Transcribed from the contract's `ShipmentStatus::is_valid_transition`
// (navin-contracts, contracts/shipment/src/types.rs) as an explicit table, so a
// drift in either direction fails here rather than on-chain.
const ALLOWED: Record<ShipmentStatusName, ShipmentStatusName[]> = {
  Created: ['InTransit', 'Cancelled', 'Disputed'],
  InTransit: ['AtCheckpoint', 'Delivered', 'Disputed', 'Cancelled'],
  AtCheckpoint: ['InTransit', 'Delivered', 'Disputed', 'Cancelled'],
  PartiallyDelivered: ['Disputed', 'Cancelled'],
  Delivered: [],
  Disputed: ['Disputed', 'Cancelled', 'Delivered'],
  Cancelled: ['Cancelled'],
  PartiallyRefunded: ['Disputed', 'Cancelled'],
};

describe('chain transition matrix (#1007)', () => {
  it.each(SHIPMENT_STATUSES.flatMap(from => SHIPMENT_STATUSES.map(to => [from, to] as const)))(
    '%s -> %s matches the contract',
    (from, to) => {
      expect(isValidChainTransition(from, to)).toBe(ALLOWED[from].includes(to));
    }
  );

  it('rejects an invalid move with 409 ERR_CHAIN_INVALID_STATUS before any chain call', () => {
    expect(() => assertValidChainTransition('Delivered', 'InTransit')).toThrow(
      expect.objectContaining({ statusCode: 409, code: ErrorCodes.CHAIN_INVALID_STATUS })
    );
  });

  it('maps every backend status explicitly', () => {
    expect(Object.keys(CHAIN_STATUS_BY_SHIPMENT_STATUS).sort()).toEqual(
      Object.values(ShipmentStatus).sort()
    );
  });
});

const SHIPMENT_ID = new Types.ObjectId().toString();
const readMock = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const updateStatusMock = jest.fn<(...args: unknown[]) => Promise<unknown>>();

async function loadAnchor() {
  jest.resetModules();
  await jest.unstable_mockModule('../src/modules/shipments/chainShipmentMapping.repo.js', () => ({
    chainShipmentMappingRepository: { read: readMock },
  }));
  await jest.unstable_mockModule('../src/services/chain/factory.js', () => ({
    getChainAdapter: () => ({ updateStatus: updateStatusMock }),
    getChainActorAddress: () => 'GTESTCALLER',
  }));
  return import('../src/modules/shipments/shipmentStatusAnchor.js');
}

const base = {
  shipmentId: SHIPMENT_ID,
  status: ShipmentStatus.IN_TRANSIT,
  previousStatus: ShipmentStatus.CREATED,
};

describe('anchorShipmentStatus (#1007)', () => {
  beforeEach(() => {
    readMock.mockReset();
    updateStatusMock.mockReset();
    readMock.mockResolvedValue({
      shipmentId: SHIPMENT_ID,
      chainShipmentId: '42',
      network: 'testnet',
    });
  });

  it('submits update_status with the on-chain id and a 32-byte canonical hash', async () => {
    updateStatusMock.mockResolvedValue({ txHash: 'e'.repeat(64), ledger: 9 });
    const { anchorShipmentStatus } = await loadAnchor();

    const result = await anchorShipmentStatus(base);

    expect(updateStatusMock).toHaveBeenCalledWith({
      caller: 'GTESTCALLER',
      shipment_id: '42',
      new_status: 'InTransit',
      data_hash: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(result).toEqual({ chainStatus: 'InTransit', txHash: 'e'.repeat(64), ledger: 9 });
  });

  it('skips statuses with no on-chain equivalent', async () => {
    const { anchorShipmentStatus } = await loadAnchor();
    expect(
      await anchorShipmentStatus({ ...base, status: ShipmentStatus.OUT_FOR_DELIVERY })
    ).toBeNull();
    expect(updateStatusMock).not.toHaveBeenCalled();
  });

  it('skips shipments that are still pending on-chain (no id yet)', async () => {
    readMock.mockResolvedValue(null);
    const { anchorShipmentStatus } = await loadAnchor();
    expect(await anchorShipmentStatus(base)).toBeNull();
    expect(updateStatusMock).not.toHaveBeenCalled();
  });

  it('refuses a move the contract would reject, without calling the chain', async () => {
    const { anchorShipmentStatus } = await loadAnchor();
    await expect(
      anchorShipmentStatus({ ...base, status: ShipmentStatus.CANCELLED, chainStatus: 'Delivered' })
    ).rejects.toMatchObject({ statusCode: 409, code: ErrorCodes.CHAIN_INVALID_STATUS });
    expect(updateStatusMock).not.toHaveBeenCalled();
  });

  it('propagates a contract RateLimitExceeded as 429 with its code', async () => {
    const { updateStatusErrorToAppError } = await import('../src/shared/types/chain.js');
    updateStatusMock.mockRejectedValue(updateStatusErrorToAppError(21));
    const { anchorShipmentStatus } = await loadAnchor();
    await expect(anchorShipmentStatus(base)).rejects.toMatchObject({
      statusCode: 429,
      code: ErrorCodes.CHAIN_RATE_LIMITED,
    });
  });
});

describe('updateShipmentStatusService — contract rejection leaves the DB untouched (#1007)', () => {
  beforeEach(() => jest.resetModules());

  it('does not save, bump status or write a milestone when the chain rejects', async () => {
    const save = jest.fn(async () => undefined);
    const shipmentDoc = {
      _id: SHIPMENT_ID,
      status: 'CREATED',
      milestones: [] as unknown[],
      save,
    };
    await jest.unstable_mockModule('../src/modules/shipments/shipments.model.js', () => ({
      Shipment: { findById: jest.fn(async () => shipmentDoc), find: jest.fn() },
      ShipmentStatus: { CREATED: 'CREATED', IN_TRANSIT: 'IN_TRANSIT' },
    }));
    await jest.unstable_mockModule('../src/modules/shipments/shipmentStatusAnchor.js', () => ({
      anchorShipmentStatus: async () => {
        throw new AppError(
          409,
          'Chain contract error: InvalidStatus',
          ErrorCodes.CHAIN_INVALID_STATUS,
          { contractCode: 5 }
        );
      },
    }));
    await jest.unstable_mockModule('../src/modules/users/users.model.js', () => ({
      UserModel: { findById: jest.fn() },
    }));
    await jest.unstable_mockModule('../src/infra/socket/io.js', () => ({
      emitStatusUpdate: jest.fn(),
      emitPaymentStatusChange: jest.fn(),
      emitTelemetryUpdate: jest.fn(),
      emitAnomalyDetected: jest.fn(),
    }));
    await jest.unstable_mockModule('../src/modules/analytics/analytics.cache.js', () => ({
      invalidateAnalyticsPerformanceCache: jest.fn(async () => undefined),
    }));
    await jest.unstable_mockModule('../src/shared/utils/auditLog.js', () => ({
      auditLog: jest.fn(),
    }));
    await jest.unstable_mockModule('../src/modules/ledger/ledger.service.js', () => ({
      createLedgerBlockService: jest.fn(),
    }));

    const { updateShipmentStatusService } =
      await import('../src/modules/shipments/shipments.service.js');

    await expect(
      updateShipmentStatusService(SHIPMENT_ID, 'IN_TRANSIT' as never)
    ).rejects.toMatchObject({
      code: ErrorCodes.CHAIN_INVALID_STATUS,
      details: { contractCode: 5 },
    });
    expect(save).not.toHaveBeenCalled();
    expect(shipmentDoc.milestones).toHaveLength(0);
  });
});
