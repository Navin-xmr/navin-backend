/**
 * #1126 — ledger block reads are isolated per organization.
 *
 * Runs the real routes, services and models against MongoDB so the tenant filter
 * itself is exercised, not a mock of it.
 */
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { Types } from 'mongoose';

import { signToken } from './fixtures/factories.js';
import { UserRole } from '../src/shared/constants/index.js';
import { ErrorCodes } from '../src/shared/http/errors.js';
import { MilestoneEvent } from '../src/shared/types/shipment.js';

await jest.unstable_mockModule('../src/infra/redis/tokenBlocklist.js', () => ({
  isTokenBlocked: jest.fn(async () => false),
  blockToken: jest.fn(async () => undefined),
}));

const { ledgerRouter } = await import('../src/modules/ledger/ledger.routes.js');
const { errorMiddleware } = await import('../src/shared/http/errorMiddleware.js');
const { LedgerBlock } = await import('../src/modules/ledger/ledger.model.js');
const { createLedgerBlock } = await import('../src/modules/ledger/ledger.repo.js');
const { Shipment } = await import('../src/modules/shipments/shipments.model.js');

const app = express();
app.use('/api/ledger', ledgerRouter);
app.use(errorMiddleware());

const LIST = '/api/ledger/blocks';
const blockUrl = (id: string) => `${LIST}/${id}`;
const verificationUrl = (id: string) => `${LIST}/${id}/verification`;

const ENTERPRISE_A = new Types.ObjectId().toString();
const LOGISTICS_A = new Types.ObjectId().toString();
const ENTERPRISE_B = new Types.ObjectId().toString();
const LOGISTICS_B = new Types.ObjectId().toString();
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

function get(path: string, organizationId?: string, role: UserRole = UserRole.VIEWER) {
  const token = signToken(
    { userId: new Types.ObjectId().toString(), role, organizationId, jti: randomUUID() },
    { expiresIn: '1h' }
  );
  return request(app).get(path).set('Authorization', `Bearer ${token}`);
}

async function seedShipment(enterpriseId: string, logisticsId: string): Promise<string> {
  const shipment = await Shipment.create({
    trackingNumber: randomUUID(),
    origin: 'Lagos',
    destination: 'Accra',
    enterpriseId,
    logisticsId,
  });
  return String(shipment._id);
}

async function seedBlock(shipmentId: string, dataHash: string): Promise<string> {
  const block = await createLedgerBlock({
    shipmentId,
    milestoneEvent: MilestoneEvent.IN_TRANSIT,
    dataHash,
    canonicalPayload: { v: 1, shipmentId },
  });
  return String(block._id);
}

const ids = (res: request.Response) => (res.body.data as Array<{ _id: string }>).map(b => b._id);

describe('ledger block organization isolation (#1126)', () => {
  let shipmentA: string;
  let shipmentB: string;
  let blockA1: string;
  let blockA2: string;
  let blockB: string;

  beforeEach(async () => {
    await Promise.all([LedgerBlock.deleteMany({}), Shipment.deleteMany({})]);
    shipmentA = await seedShipment(ENTERPRISE_A, LOGISTICS_A);
    shipmentB = await seedShipment(ENTERPRISE_B, LOGISTICS_B);
    blockA1 = await seedBlock(shipmentA, HASH_A);
    blockB = await seedBlock(shipmentB, HASH_B);
    blockA2 = await seedBlock(shipmentA, HASH_A);
  });

  describe.each([
    ['enterprise', ENTERPRISE_A],
    ['logistics', LOGISTICS_A],
  ])('own organization (%s party)', (_party, org) => {
    it('lists only its own blocks and counts only those in meta.total', async () => {
      const res = await get(LIST, org);
      expect(res.status).toBe(200);
      expect(ids(res)).toEqual([blockA2, blockA1]);
      expect(res.body.meta).toMatchObject({ total: 2, hasMore: false });
      expect(JSON.stringify(res.body)).not.toContain(HASH_B);
    });

    it('reads its own block and verification bundle', async () => {
      const block = await get(blockUrl(blockA1), org);
      expect(block.status).toBe(200);
      expect(block.body.data._id).toBe(blockA1);

      const verification = await get(verificationUrl(blockA1), org);
      expect(verification.status).toBe(200);
      expect(verification.body.data.dataHash).toBe(HASH_A);
    });
  });

  describe('cross-tenant access', () => {
    it.each([UserRole.ADMIN, UserRole.MANAGER, UserRole.VIEWER])(
      '404s for %s on another organization block, exactly like a missing block',
      async role => {
        const missing = new Types.ObjectId().toString();
        for (const url of [blockUrl, verificationUrl]) {
          const foreign = await get(url(blockB), ENTERPRISE_A, role);
          const absent = await get(url(missing), ENTERPRISE_A, role);
          expect(foreign.status).toBe(404);
          expect(foreign.body.code ?? foreign.body.error?.code).toBe(
            ErrorCodes.LEDGER_BLOCK_NOT_FOUND
          );
          expect(foreign.body.message).toBe(absent.body.message);
          expect(JSON.stringify(foreign.body)).not.toContain(HASH_B);
        }
      }
    );

    it('returns an empty page when filtering by another organization shipment', async () => {
      const res = await get(`${LIST}?shipmentId=${shipmentB}`, ENTERPRISE_A);
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual([]);
      expect(res.body.meta).toMatchObject({ total: 0, hasMore: false });
    });

    it('returns an empty page for an organization without shipments', async () => {
      const res = await get(LIST, new Types.ObjectId().toString());
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual([]);
      expect(res.body.meta.total).toBe(0);
    });

    it('stays scoped across cursor pages', async () => {
      const first = await get(`${LIST}?limit=1`, ENTERPRISE_A);
      expect(ids(first)).toEqual([blockA2]);
      expect(first.body.meta).toMatchObject({ total: 2, hasMore: true });

      const second = await get(
        `${LIST}?limit=1&cursor=${first.body.meta.nextCursor}`,
        ENTERPRISE_A
      );
      expect(ids(second)).toEqual([blockA1]);
      expect(second.body.meta).toMatchObject({ total: 2, hasMore: false });
    });
  });

  it('narrows to a single owned shipment with the shipmentId filter', async () => {
    const other = await seedShipment(ENTERPRISE_A, LOGISTICS_B);
    const otherBlock = await seedBlock(other, HASH_A);
    const res = await get(`${LIST}?shipmentId=${other}`, ENTERPRISE_A);
    expect(ids(res)).toEqual([otherBlock]);
    expect(res.body.meta.total).toBe(1);
  });

  it('keeps blocks of a soft-deleted shipment visible to its parties only', async () => {
    await Shipment.findByIdAndUpdate(shipmentA, { deletedAt: new Date() });
    expect((await get(LIST, ENTERPRISE_A)).body.meta.total).toBe(2);
    for (const url of [blockUrl, verificationUrl]) {
      expect((await get(url(blockA1), ENTERPRISE_A)).status).toBe(200);
      expect((await get(url(blockA1), ENTERPRISE_B)).status).toBe(404);
    }
  });

  it('gives SUPER_ADMIN cross-organization access on all three routes', async () => {
    const list = await get(LIST, undefined, UserRole.SUPER_ADMIN);
    expect(ids(list)).toEqual([blockA2, blockB, blockA1]);
    expect(list.body.meta.total).toBe(3);

    const filtered = await get(`${LIST}?shipmentId=${shipmentB}`, undefined, UserRole.SUPER_ADMIN);
    expect(ids(filtered)).toEqual([blockB]);

    for (const url of [blockUrl, verificationUrl]) {
      expect((await get(url(blockB), undefined, UserRole.SUPER_ADMIN)).status).toBe(200);
    }
  });

  describe.each([
    ['list', () => LIST],
    ['block', () => blockUrl(blockA1)],
    ['verification', () => verificationUrl(blockA1)],
  ])('%s route guards', (_route, path) => {
    it('401s without a token', async () => {
      expect((await request(app).get(path())).status).toBe(401);
    });

    it.each([UserRole.DRIVER, UserRole.CUSTOMER])('403s for role %s', async role => {
      expect((await get(path(), ENTERPRISE_A, role)).status).toBe(403);
    });

    it.each([
      ['no organization', undefined],
      ['a malformed organization id', 'not-an-id'],
    ])('403s for a caller with %s', async (_label, org) => {
      const res = await get(path(), org, UserRole.ADMIN);
      expect(res.status).toBe(403);
      expect(res.body.code ?? res.body.error?.code).toBe(ErrorCodes.FORBIDDEN);
    });
  });
});
