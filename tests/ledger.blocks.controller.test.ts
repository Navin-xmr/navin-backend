import { describe, expect, it, jest, beforeEach } from '@jest/globals';
import type { Request, Response } from 'express';
import { AppError } from '../src/shared/http/errors.js';
import { createLedgerBlock } from '../src/modules/ledger/ledger.repo.js';

const getLedgerBlocksServiceMock = jest.fn();
const getLedgerBlockByIdServiceMock = jest.fn();
const getLedgerBlockVerificationServiceMock = jest.fn();

await jest.unstable_mockModule('../src/modules/ledger/ledger.service.js', () => ({
  getLedgerBlocksService: getLedgerBlocksServiceMock,
  getLedgerBlockByIdService: getLedgerBlockByIdServiceMock,
  getLedgerBlockVerificationService: getLedgerBlockVerificationServiceMock,
}));

const { getLedgerBlocks, getLedgerBlockById, getLedgerBlockVerification } = await import(
  '../src/modules/ledger/ledger.controller.js',
);

describe('GET /api/ledger/blocks controller', () => {
  beforeEach(() => {
    getLedgerBlocksServiceMock.mockReset();
    getLedgerBlockByIdServiceMock.mockReset();
    getLedgerBlockVerificationServiceMock.mockReset();
  });

  it('passes the validated ledger block id parameter to the service', async () => {
    getLedgerBlockByIdServiceMock.mockResolvedValue({ _id: 'lb1' });

    const user = { organizationId: '507f1f77bcf86cd799439021', role: 'VIEWER' };
    const req = { params: { id: 'lb1' }, user } as unknown as Request;
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    } as unknown as Response;

    await getLedgerBlockById(req, res);

    expect(getLedgerBlockByIdServiceMock).toHaveBeenCalledWith('lb1', user);
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('throws AppError 400 with a registered code when milestoneEvent is missing', async () => {
    await expect(
      createLedgerBlock({ shipmentId: '507f1f77bcf86cd799439011' }),
    ).rejects.toMatchObject({
      statusCode: 400,
      code: 'ERR_BAD_REQUEST',
      message: 'milestoneEvent or eventType is required',
    });
  });

  it('returns 200 with envelope {success,message,data,meta}', async () => {
    getLedgerBlocksServiceMock.mockResolvedValue({
      data: [
        {
          _id: 'lb1',
          shipmentId: '507f1f77bcf86cd799439011',
          milestoneEvent: 'DELIVERED',
          blockNumber: 101,
          ledger: 101,
          verified: true,
        },
      ],
      nextCursor: 'lb1',
      hasMore: true,
      total: 2,
    });

    const req = {
      query: { limit: '1' },
    } as unknown as Request;

    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    } as unknown as Response;

    await getLedgerBlocks(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      success: true,
      message: 'Ledger blocks retrieved',
      data: expect.any(Array),
      meta: {
        total: 2,
        hasMore: true,
        nextCursor: 'lb1',
      },
    });
  });

  it('passes milestoneEvent filter to service', async () => {
    getLedgerBlocksServiceMock.mockResolvedValue({
      data: [{ _id: 'lb1', milestoneEvent: 'SETTLEMENT_COMPLETED' }],
      nextCursor: null,
      hasMore: false,
      total: 1,
    });

    const req = {
      query: { milestoneEvent: 'SETTLEMENT_COMPLETED', limit: '10' },
      user: { organizationId: '507f1f77bcf86cd799439021', role: 'VIEWER' },
    } as unknown as Request;

    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    } as unknown as Response;

    await getLedgerBlocks(req, res);

    expect(getLedgerBlocksServiceMock).toHaveBeenCalledWith(
      expect.objectContaining({ milestoneEvent: 'SETTLEMENT_COMPLETED' }),
      { organizationId: '507f1f77bcf86cd799439021', role: 'VIEWER' },
    );
  });

  it('returns 200 with empty array when no ledger blocks match filters', async () => {
    getLedgerBlocksServiceMock.mockResolvedValue({
      data: [],
      nextCursor: null,
      hasMore: false,
      total: 0,
    });

    const req = { query: {} } as unknown as Request;
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    } as unknown as Response;

    await getLedgerBlocks(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      success: true,
      message: 'Ledger blocks retrieved',
      data: [],
      meta: {
        total: 0,
        hasMore: false,
        nextCursor: null,
      },
    });
  });

  // ──────────────────────────────────────────────────────────────────────────
  // dataHash field tests (issue #660)
  // ──────────────────────────────────────────────────────────────────────────

  it('getLedgerBlockById returns dataHash when present on the block', async () => {
    const block = {
      _id: 'lb2',
      shipmentId: '507f1f77bcf86cd799439012',
      milestoneEvent: 'PROOF_SUBMITTED',
      blockNumber: 5,
      ledger: 5,
      verified: false,
      transactionHash: 'stellar-tx-abc',
      dataHash: 'a'.repeat(64), // 64-char hex SHA-256 digest
    };

    getLedgerBlockByIdServiceMock.mockResolvedValue(block);

    const req = { params: { id: 'lb2' } } as any;
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    } as any;

    await getLedgerBlockById(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: true,
        data: expect.objectContaining({ dataHash: 'a'.repeat(64) }),
      }),
    );
  });

  it('getLedgerBlockById omits dataHash when absent from the block', async () => {
    const block = {
      _id: 'lb3',
      shipmentId: '507f1f77bcf86cd799439013',
      milestoneEvent: 'IN_TRANSIT',
      blockNumber: 2,
      ledger: 2,
      verified: false,
      // no dataHash — pre-existing block
    };

    getLedgerBlockByIdServiceMock.mockResolvedValue(block);

    const req = { params: { id: 'lb3' } } as any;
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    } as any;

    await getLedgerBlockById(req, res);

    const payload = (res.json as jest.Mock).mock.calls[0][0];
    expect(payload.data).not.toHaveProperty('dataHash');
  });

  it('getLedgerBlocks surfaces dataHash on each block in the page', async () => {
    const hash = 'b'.repeat(64);
    getLedgerBlocksServiceMock.mockResolvedValue({
      data: [
        {
          _id: 'lb4',
          shipmentId: '507f1f77bcf86cd799439014',
          milestoneEvent: 'DELIVERED',
          blockNumber: 10,
          ledger: 10,
          verified: true,
          transactionHash: 'stellar-tx-def',
          dataHash: hash,
        },
      ],
      nextCursor: null,
      hasMore: false,
      total: 1,
    });

    const req = { query: { limit: '10' } } as any;
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    } as any;

    await getLedgerBlocks(req, res);

    const payload = (res.json as jest.Mock).mock.calls[0][0];
    expect(payload.data[0]).toHaveProperty('dataHash', hash);
  });

  // ──────────────────────────────────────────────────────────────────────────
  // Verification endpoint tests (GET /api/ledger/blocks/:id/verification)
  // ──────────────────────────────────────────────────────────────────────────

  it('GET /api/ledger/blocks/:id/verification includes network field', async () => {
    getLedgerBlockVerificationServiceMock.mockResolvedValue({
      canonicalPayload: { shipmentId: 'ship-1', event: 'DELIVERED' },
      dataHash: 'c'.repeat(64),
      txHash: 'stellar-tx-hash-123',
      transactionHash: 'stellar-tx-hash-123',
      ledger: 12345,
      network: 'testnet',
    });

    const user = { organizationId: '507f1f77bcf86cd799439021', role: 'VIEWER' };
    const req = { params: { id: 'lb5' }, user } as any;
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    } as any;

    await getLedgerBlockVerification(req, res);

    expect(getLedgerBlockVerificationServiceMock).toHaveBeenCalledWith('lb5', user);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: true,
        message: 'Ledger block verification retrieved',
        data: expect.objectContaining({
          network: 'testnet',
          txHash: 'stellar-tx-hash-123',
          dataHash: 'c'.repeat(64),
          ledger: 12345,
        }),
      }),
    );
  });
});
