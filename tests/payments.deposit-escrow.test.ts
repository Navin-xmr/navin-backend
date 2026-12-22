import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { Types } from 'mongoose';
import { createChainAdapterMock, createChainFactoryMock } from './helpers/mocks.js';

const mockCreatePayment = jest.fn<(...args: unknown[]) => Promise<Record<string, unknown>>>();
const chainAdapter = createChainAdapterMock();
const mockDepositEscrow = jest.fn<(...args: unknown[]) => Promise<unknown>>();
(chainAdapter as Record<string, unknown>).depositEscrow = mockDepositEscrow;

jest.resetModules();

await jest.unstable_mockModule('../src/modules/payments/payments.repo.js', () => ({
  createPayment: mockCreatePayment,
  getPaymentById: jest.fn(),
  getPaymentByShipmentId: jest.fn(),
  getPayments: jest.fn(),
  updatePaymentStatus: jest.fn(),
}));

await jest.unstable_mockModule('../src/services/chain/factory.js', () =>
  createChainFactoryMock(chainAdapter)
);

await jest.unstable_mockModule('../src/infra/socket/io.js', () => ({
  emitPaymentStatusChange: jest.fn(),
}));

await jest.unstable_mockModule('../src/shared/utils/auditLog.js', () => ({
  auditLog: jest.fn(),
}));

await jest.unstable_mockModule('../src/services/queue.service.js', () => ({
  dispatchAlert: jest.fn(async () => undefined),
  enqueueTransaction: jest.fn(async () => undefined),
}));

const { createPaymentService } = await import('../src/modules/payments/payments.service.js');
const { AppError, ErrorCodes } = await import('../src/shared/http/errors.js');
const { PaymentStatus } = await import('../src/modules/payments/payments.model.js');

const PAYER = 'GABQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQHGPC';
const SHIPMENT_ID = new Types.ObjectId().toHexString();
const ORG_ID = new Types.ObjectId().toHexString();

describe('createPaymentService — deposit_escrow (#1022)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockDepositEscrow.mockResolvedValue({
      txHash: 'a'.repeat(64),
      ledger: 512405,
      simulated: false,
    });
    mockCreatePayment.mockImplementation(async (input: unknown) => ({
      _id: new Types.ObjectId().toHexString(),
      ...(input as Record<string, unknown>),
    }));
  });

  it('converts 7-decimal XLMN amounts to exact integer stroops and persists ESCROWED only after confirmation', async () => {
    const result = await createPaymentService({
      shipmentId: SHIPMENT_ID,
      chainShipmentId: 42,
      organizationId: ORG_ID,
      amount: 12.3456789,
      token: 'XLMN',
      payerAddress: PAYER,
    });

    expect(mockDepositEscrow).toHaveBeenCalledWith({
      from: PAYER,
      shipment_id: 42,
      amount: '123456789',
    });
    expect(mockCreatePayment).toHaveBeenCalledWith(
      expect.objectContaining({
        status: PaymentStatus.ESCROWED,
        stellarTxHash: 'a'.repeat(64),
        stellarTxLedger: 512405,
      })
    );
    expect(result.status).toBe(PaymentStatus.ESCROWED);
  });

  it('handles scientific-notation 1e-7 stroop boundary without float drift', async () => {
    await createPaymentService({
      shipmentId: SHIPMENT_ID,
      chainShipmentId: 7,
      organizationId: ORG_ID,
      amount: 1e-7,
      token: 'XLMN',
      payerAddress: PAYER,
    });

    expect(mockDepositEscrow).toHaveBeenCalledWith({
      from: PAYER,
      shipment_id: 7,
      amount: '1',
    });
  });

  it('rejects amounts exceeding 7 decimal places before submitting on-chain', async () => {
    await expect(
      createPaymentService({
        shipmentId: SHIPMENT_ID,
        chainShipmentId: 7,
        organizationId: ORG_ID,
        amount: 1.12345678,
        token: 'XLMN',
        payerAddress: PAYER,
      })
    ).rejects.toMatchObject({
      statusCode: 422,
      code: ErrorCodes.CHAIN_INVALID_AMOUNT,
    });

    expect(mockDepositEscrow).not.toHaveBeenCalled();
    expect(mockCreatePayment).not.toHaveBeenCalled();
  });

  it('rejects non-XLMN tokens for escrow deposits', async () => {
    await expect(
      createPaymentService({
        shipmentId: SHIPMENT_ID,
        chainShipmentId: 7,
        organizationId: ORG_ID,
        amount: 10,
        token: 'USDC',
        payerAddress: PAYER,
      })
    ).rejects.toMatchObject({
      statusCode: 422,
      code: ErrorCodes.CHAIN_INVALID_AMOUNT,
    });

    expect(mockDepositEscrow).not.toHaveBeenCalled();
    expect(mockCreatePayment).not.toHaveBeenCalled();
  });

  it('does not persist payment when depositEscrow throws EscrowLocked', async () => {
    mockDepositEscrow.mockRejectedValueOnce(
      new AppError(409, 'Escrow is already locked', ErrorCodes.CHAIN_ESCROW_LOCKED)
    );

    await expect(
      createPaymentService({
        shipmentId: SHIPMENT_ID,
        chainShipmentId: 7,
        organizationId: ORG_ID,
        amount: 10,
        token: 'XLMN',
        payerAddress: PAYER,
      })
    ).rejects.toMatchObject({
      statusCode: 409,
      code: ErrorCodes.CHAIN_ESCROW_LOCKED,
    });

    expect(mockCreatePayment).not.toHaveBeenCalled();
  });

  it('does not persist payment when depositEscrow throws InsufficientFunds', async () => {
    mockDepositEscrow.mockRejectedValueOnce(
      new AppError(422, 'Insufficient token balance', ErrorCodes.CHAIN_INSUFFICIENT_FUNDS)
    );

    await expect(
      createPaymentService({
        shipmentId: SHIPMENT_ID,
        chainShipmentId: 7,
        organizationId: ORG_ID,
        amount: 10,
        token: 'XLMN',
        payerAddress: PAYER,
      })
    ).rejects.toMatchObject({
      statusCode: 422,
      code: ErrorCodes.CHAIN_INSUFFICIENT_FUNDS,
    });

    expect(mockCreatePayment).not.toHaveBeenCalled();
  });
});
