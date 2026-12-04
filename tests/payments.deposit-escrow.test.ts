/**
 * P14-06 / #1022 — deposit escrow via deposit_escrow(from, shipment_id, amount).
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import { Types } from 'mongoose';

import {
  createChainAdapterMock,
  createChainFactoryMock,
  createSocketIoMock,
} from './helpers/mocks.js';

const shipmentId = new Types.ObjectId();
const paymentId = new Types.ObjectId();
const actor = `G${'A'.repeat(55)}`;

const depositEscrowMock = jest.fn(
  async (input: { from: string; shipment_id: string; amount: string }) => ({
    txHash: 'a'.repeat(64),
    ledger: 12,
    simulated: true,
    shipmentId: input.shipment_id,
    amountStroops: input.amount,
  })
);

const adapter = createChainAdapterMock({
  depositEscrow: depositEscrowMock,
});

const updatePaymentStatus = jest.fn(
  async (_id: string, status: string, stellarTxHash?: string) => ({
    _id,
    shipmentId,
    amount: 150.1234567,
    status,
    stellarTxHash,
  })
);

let payment: Record<string, unknown>;

jest.resetModules();

await jest.unstable_mockModule('../src/modules/payments/payments.repo.js', () => ({
  getPaymentById: jest.fn(async () => payment),
  getPaymentByShipmentId: jest.fn(async () => payment),
  updatePaymentStatus,
  refundPayment: jest.fn(),
  createPayment: jest.fn(),
  getPaymentsByOrganization: jest.fn(),
  disputePayment: jest.fn(),
}));

await jest.unstable_mockModule('../src/services/chain/factory.js', () =>
  createChainFactoryMock(adapter)
);

await jest.unstable_mockModule('../src/infra/socket/io.js', () => createSocketIoMock());
await jest.unstable_mockModule('../src/shared/utils/auditLog.js', () => ({
  auditLog: jest.fn(),
}));

const service = await import('../src/modules/payments/payments.service.js');
const { ErrorCodes } = await import('../src/shared/http/errors.js');
const { decimalToStroops } = await import('../src/modules/payments/payments.reconciliation.js');

describe('P14-06 deposit_escrow', () => {
  beforeEach(() => {
    payment = { _id: paymentId, shipmentId, amount: 150.1234567, status: 'Pending' };
    jest.clearAllMocks();
  });

  it('converts 7-decimal amount to exact stroops and updates status only after confirmation', async () => {
    expect(decimalToStroops('150.1234567')).toBe(1501234567n);
    expect(decimalToStroops('0.0000001')).toBe(1n);

    const receipt = await service.depositEscrowService(paymentId.toString(), {
      from: actor,
      shipmentId: shipmentId.toString(),
    });

    expect(depositEscrowMock).toHaveBeenCalledWith({
      from: actor,
      shipment_id: shipmentId.toString(),
      amount: '1501234567',
    });
    expect(receipt.txHash).toBe('a'.repeat(64));
    expect(updatePaymentStatus).not.toHaveBeenCalled();

    const reconciled = await service.reconcileEscrowDepositService({
      shipmentId: shipmentId.toString(),
      amount: '1501234567',
      txHash: receipt.txHash,
    });
    expect(updatePaymentStatus).toHaveBeenCalledWith(
      paymentId.toString(),
      'Escrowed',
      receipt.txHash
    );
    expect(reconciled.status).toBe('Escrowed');
  });

  it('maps EscrowLocked to ERR_CHAIN_ESCROW_LOCKED (409)', async () => {
    depositEscrowMock.mockRejectedValueOnce(new Error('contract rejected: EscrowLocked'));

    await expect(
      service.depositEscrowService(paymentId.toString(), {
        from: actor,
        shipmentId: shipmentId.toString(),
      })
    ).rejects.toMatchObject({
      statusCode: 409,
      code: ErrorCodes.CHAIN_ESCROW_LOCKED,
    });
  });

  it('maps InsufficientFunds to ERR_CHAIN_INSUFFICIENT_FUNDS (422)', async () => {
    depositEscrowMock.mockRejectedValueOnce(new Error('contract rejected: InsufficientFunds'));

    await expect(
      service.depositEscrowService(paymentId.toString(), {
        from: actor,
        shipmentId: shipmentId.toString(),
      })
    ).rejects.toMatchObject({
      statusCode: 422,
      code: ErrorCodes.CHAIN_INSUFFICIENT_FUNDS,
    });
  });

  it('rejects amounts with more than 7 decimal places before calling chain adapter', async () => {
    await expect(
      service.depositEscrowService(paymentId.toString(), {
        from: actor,
        shipmentId: shipmentId.toString(),
        amount: '10.12345678',
      })
    ).rejects.toMatchObject({
      statusCode: 400,
      code: ErrorCodes.CHAIN_INVALID_AMOUNT,
    });
    expect(depositEscrowMock).not.toHaveBeenCalled();
  });
});
