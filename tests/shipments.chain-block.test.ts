/**
 * #1002 — the `chain` block on shipment responses: present once anchored,
 * absent while pending. Exercised through the controller so the response
 * envelope is what clients actually see.
 */
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { Types } from 'mongoose';

const SHIPMENT_ID = new Types.ObjectId().toString();
const TX_HASH = 'd'.repeat(64);
const CONTRACT_ID = 'CACAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAINCW';

const readMock = jest.fn<(...args: unknown[]) => Promise<unknown>>();

async function loadController() {
  jest.resetModules();
  await jest.unstable_mockModule('../src/modules/shipments/shipments.model.js', () => ({
    Shipment: {
      findById: () => ({
        lean: async () => ({ _id: SHIPMENT_ID, trackingNumber: 'NVN-1', status: 'CREATED' }),
      }),
    },
    ShipmentStatus: { CREATED: 'CREATED' },
  }));
  await jest.unstable_mockModule('../src/modules/shipments/chainShipmentMapping.repo.js', () => ({
    chainShipmentMappingRepository: { read: readMock },
  }));
  return import('../src/modules/shipments/shipments.controller.js');
}

async function getShipment() {
  const { getShipmentById } = await loadController();
  let body: { data: Record<string, unknown> } | undefined;
  const res = {
    status: () => res,
    json: (payload: typeof body) => {
      body = payload;
      return res;
    },
    setHeader: () => res,
  };
  await getShipmentById(
    { params: { id: SHIPMENT_ID }, user: { role: 'SUPER_ADMIN' } } as never,
    res as never
  );
  return body!.data;
}

describe('GET /shipments/:id — chain block (#1002)', () => {
  beforeEach(() => readMock.mockReset());

  it('is absent while the shipment has no on-chain id yet', async () => {
    readMock.mockResolvedValue(null);
    const data = await getShipment();
    expect(data.trackingNumber).toBe('NVN-1');
    expect(data).not.toHaveProperty('chain');
  });

  it('is absent while a mapping exists but the anchoring tx is not recorded', async () => {
    readMock.mockResolvedValue({
      shipmentId: SHIPMENT_ID,
      chainShipmentId: '9',
      network: 'testnet',
    });
    expect(await getShipment()).not.toHaveProperty('chain');
  });

  it('exposes shipmentId, contractId, txHash and ledger once anchored', async () => {
    readMock.mockResolvedValue({
      shipmentId: SHIPMENT_ID,
      chainShipmentId: '42',
      network: 'testnet',
      contractId: CONTRACT_ID,
      txHash: TX_HASH,
      ledger: 1234,
    });
    expect((await getShipment()).chain).toEqual({
      shipmentId: '42',
      contractId: CONTRACT_ID,
      txHash: TX_HASH,
      ledger: 1234,
    });
  });

  it('never fails the read when the mapping lookup errors', async () => {
    readMock.mockRejectedValue(new Error('mongo down'));
    const data = await getShipment();
    expect(data.trackingNumber).toBe('NVN-1');
    expect(data).not.toHaveProperty('chain');
  });
});
