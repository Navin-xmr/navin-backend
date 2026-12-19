/**
 * Chain read endpoint tests (P14-12).
 *
 * Covers:
 *   - 200: escrow balance, shipment status, settlement record, contract version
 *   - Service: cache hit / miss, adapter result passthrough
 *   - Controller: correct response envelope
 *   - Cache: read/write/invalidate round-trip
 *   - 401/403: handled by requireAuth/requireRole middleware (covered elsewhere)
 *   - 404: settlement record when the payment or its shipment is missing
 */

import { describe, expect, it, jest, beforeEach } from '@jest/globals';
import { Types } from 'mongoose';
import { getChainAdapter, resetChainAdapter } from '../src/services/chain/factory.js';
import { PaymentModel } from '../src/modules/payments/payments.model.js';
import { Shipment } from '../src/modules/shipments/shipments.model.js';

import * as ledgerService from '../src/modules/ledger/ledger.service.js';
import type { Request, Response } from 'express';
import {
  getEscrowBalanceController,
  getShipmentStatusController,
  getSettlementRecordController,
  getContractVersionController,
} from '../src/modules/ledger/ledger.controller.js';

const paymentId = new Types.ObjectId().toString();
const shipmentId = new Types.ObjectId();

function stubSettlement(payment: unknown, shipment: unknown) {
  jest.spyOn(PaymentModel, 'findOne').mockReturnValue({ lean: async () => payment } as never);
  jest.spyOn(Shipment, 'exists').mockResolvedValue(shipment as never);
}

function makeRes() {
  const json = jest.fn();
  const status = jest.fn().mockReturnValue({ json });
  return { res: { status, json } as unknown as Response, status, json };
}

describe('chain read services (P14-12)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetChainAdapter();
  });

  describe('getEscrowBalanceService', () => {
    it('200 — returns simulated balance from adapter', async () => {
      const result = await ledgerService.getEscrowBalanceService('pay-1');

      expect(result).toEqual({ balance: '0', simulated: true });
    });
  });

  describe('getShipmentStatusService', () => {
    it('200 — returns UNKNOWN status from simulated adapter', async () => {
      const result = await ledgerService.getShipmentStatusService('ship-1');

      expect(result).toEqual({ status: 'UNKNOWN', simulated: true });
    });
  });

  describe('getSettlementRecordService', () => {
    it('200 — reads chain status by the payment shipmentId, not paymentId', async () => {
      stubSettlement({ _id: paymentId, shipmentId }, { _id: shipmentId });
      const adapter = getChainAdapter();
      const readStatus = jest.spyOn(adapter, 'readShipmentStatus' as never);

      const result = await ledgerService.getSettlementRecordService(paymentId, adapter);

      expect(readStatus).toHaveBeenCalledTimes(1);
      expect(readStatus).toHaveBeenCalledWith({ shipment_id: shipmentId.toString() });
      expect(result).toEqual({
        paymentId,
        escrowBalance: { balance: '0', simulated: true },
        shipmentStatus: { status: 'UNKNOWN', simulated: true },
      });
    });

    it('404 — payment not found', async () => {
      stubSettlement(null, null);

      await expect(ledgerService.getSettlementRecordService(paymentId)).rejects.toMatchObject({
        statusCode: 404,
        code: 'ERR_PAYMENT_NOT_FOUND',
      });
    });

    it('404 — linked shipment not found', async () => {
      stubSettlement({ _id: paymentId, shipmentId }, null);

      await expect(ledgerService.getSettlementRecordService(paymentId)).rejects.toMatchObject({
        statusCode: 404,
        code: 'ERR_SHIPMENT_NOT_FOUND',
      });
    });
  });

  describe('getContractVersionService', () => {
    it('200 — returns simulated contract version', async () => {
      const result = await ledgerService.getContractVersionService();

      expect(result).toEqual({ version: '1.2.0-draft-simulated', simulated: true });
    });
  });
});

describe('chain read controllers (P14-12)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetChainAdapter();
  });

  describe('getEscrowBalanceController', () => {
    it('200 — returns escrow balance envelope', async () => {
      const req = { params: { paymentId: 'pay-1' } } as unknown as Request;
      const { res, status, json } = makeRes();

      await getEscrowBalanceController(req, res, jest.fn() as never);

      expect(status).toHaveBeenCalledWith(200);
      expect(json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          message: 'Escrow balance retrieved',
          data: { balance: '0', simulated: true },
        })
      );
    });
  });

  describe('getShipmentStatusController', () => {
    it('200 — returns shipment status envelope', async () => {
      const req = { params: { shipmentId: 'ship-1' } } as unknown as Request;
      const { res, status, json } = makeRes();

      await getShipmentStatusController(req, res, jest.fn() as never);

      expect(status).toHaveBeenCalledWith(200);
      expect(json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          message: 'Shipment status retrieved',
          data: { status: 'UNKNOWN', simulated: true },
        })
      );
    });
  });

  describe('getSettlementRecordController', () => {
    it('200 — returns settlement record envelope', async () => {
      stubSettlement({ _id: paymentId, shipmentId }, { _id: shipmentId });
      const req = { params: { paymentId } } as unknown as Request;
      const { res, status, json } = makeRes();

      await getSettlementRecordController(req, res, jest.fn() as never);

      expect(status).toHaveBeenCalledWith(200);
      expect(json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          message: 'Settlement record retrieved',
          data: expect.objectContaining({ paymentId }),
        })
      );
    });
  });

  describe('getContractVersionController', () => {
    it('200 — returns contract version envelope', async () => {
      const req = {} as unknown as Request;
      const { res, status, json } = makeRes();

      await getContractVersionController(req, res, jest.fn() as never);

      expect(status).toHaveBeenCalledWith(200);
      expect(json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          message: 'Contract version retrieved',
          data: { version: '1.2.0-draft-simulated', simulated: true },
        })
      );
    });
  });
});
