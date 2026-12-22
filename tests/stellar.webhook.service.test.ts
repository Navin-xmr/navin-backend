import { describe, expect, it, jest } from '@jest/globals';
import { Types } from 'mongoose';

const paymentId = new Types.ObjectId().toString();
const shipmentId = new Types.ObjectId();
const createLedgerBlockService = jest.fn<(input: Record<string, unknown>) => Promise<unknown>>();

jest.resetModules();
jest.unstable_mockModule('../src/modules/ledger/ledger.service.js', () => ({
  createLedgerBlockService,
}));
jest.unstable_mockModule('../src/modules/payments/payments.service.js', () => ({
  updatePaymentStatusService: jest.fn(async () => ({})),
}));

const { PaymentModel } = await import('../src/modules/payments/payments.model.js');
const { generateDataHash } = await import('../src/shared/utils/crypto.js');
const { handleStellarWebhookEvent } =
  await import('../src/modules/webhooks/stellar.webhook.service.js');

describe('handleStellarWebhookEvent', () => {
  it('release writes a verifiable ledger block', async () => {
    jest
      .spyOn(PaymentModel, 'findById')
      .mockReturnValue({ lean: async () => ({ _id: paymentId, shipmentId }) } as never);

    await handleStellarWebhookEvent({
      id: 'evt_1',
      type: 'release',
      paymentId,
      transactionHash: 'abc123',
      amount: 100,
      timestamp: '2026-01-15T12:30:00.000Z',
    });

    expect(createLedgerBlockService).toHaveBeenCalledTimes(1);
    const block = createLedgerBlockService.mock.calls[0][0];
    expect(block).not.toHaveProperty('eventType');
    expect(block).toMatchObject({
      shipmentId: shipmentId.toString(),
      milestoneEvent: 'SETTLEMENT_COMPLETED',
      transactionHash: 'abc123',
      canonicalPayload: {
        actor: null,
        event: 'SETTLEMENT_COMPLETED',
        metadata: { paymentId },
        shipmentId: shipmentId.toString(),
        timestamp: '2026-01-15T12:30:00.000Z',
        v: 1,
      },
    });
    expect(block.dataHash).toBe(generateDataHash(block.canonicalPayload));
  });
});
