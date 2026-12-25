/**
 * #1129 — GET /api/analytics/summary is locked to the caller's organization.
 *
 * Runs the real route, controller and service against MongoDB so the tenant
 * filter itself is exercised, not a mock of it.
 */
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { Types } from 'mongoose';

import { redisMock, signToken } from './fixtures/factories.js';
import { UserRole } from '../src/shared/constants/index.js';

// No jest.resetModules(): it would load a second mongoose, not the one tests/setup.ts connects.
await jest.unstable_mockModule('../src/infra/redis/connection.js', () => redisMock());

const { analyticsRouter } = await import('../src/modules/analytics/analytics.routes.js');
const { errorMiddleware } = await import('../src/shared/http/errorMiddleware.js');
const { Shipment } = await import('../src/modules/shipments/shipments.model.js');

const app = express();
app.use('/api/analytics', analyticsRouter);
app.use(errorMiddleware());

const SUMMARY = '/api/analytics/summary';
const ORG_A = new Types.ObjectId().toString();
const ORG_B = new Types.ObjectId().toString();
const ORG_A_SHIPMENTS = 1;
const ORG_B_SHIPMENTS = 2;

function getSummary(role: UserRole, organizationId?: string, query: Record<string, string> = {}) {
  const token = signToken({ userId: new Types.ObjectId().toString(), role, organizationId });
  return request(app).get(SUMMARY).query(query).set('Authorization', `Bearer ${token}`);
}

async function seedShipments(organizationId: string, count: number) {
  await Shipment.create(
    Array.from({ length: count }, () => ({
      trackingNumber: new Types.ObjectId().toString(),
      origin: 'Lagos',
      destination: 'Accra',
      enterpriseId: organizationId,
      logisticsId: organizationId,
    }))
  );
}

describe('analytics summary organization isolation (#1129)', () => {
  beforeEach(async () => {
    await Shipment.deleteMany({});
    await seedShipments(ORG_A, ORG_A_SHIPMENTS);
    await seedShipments(ORG_B, ORG_B_SHIPMENTS);
  });

  describe.each([UserRole.ADMIN, UserRole.MANAGER])('%s', role => {
    it('gets the summary of its own organization by default', async () => {
      const res = await getSummary(role, ORG_A);
      expect(res.status).toBe(200);
      expect(res.body.data.totalShipmentsThisMonth).toBe(ORG_A_SHIPMENTS);
    });

    it("still gets its own summary when passing another organization's id", async () => {
      const res = await getSummary(role, ORG_A, { organizationId: ORG_B });
      expect(res.status).toBe(200);
      expect(res.body.data.totalShipmentsThisMonth).toBe(ORG_A_SHIPMENTS);
    });

    it.each([
      ['no organization', undefined],
      ['a malformed organization id', 'not-an-id'],
    ])('403s with %s, even with an override', async (_label, organizationId) => {
      expect((await getSummary(role, organizationId)).status).toBe(403);
      expect((await getSummary(role, organizationId, { organizationId: ORG_B })).status).toBe(403);
    });
  });

  describe('SUPER_ADMIN', () => {
    it('can override the organization', async () => {
      const res = await getSummary(UserRole.SUPER_ADMIN, ORG_A, { organizationId: ORG_B });
      expect(res.status).toBe(200);
      expect(res.body.data.totalShipmentsThisMonth).toBe(ORG_B_SHIPMENTS);
    });

    it('defaults to its own organization, or to all when it has none', async () => {
      const own = await getSummary(UserRole.SUPER_ADMIN, ORG_A);
      expect(own.body.data.totalShipmentsThisMonth).toBe(ORG_A_SHIPMENTS);

      const all = await getSummary(UserRole.SUPER_ADMIN);
      expect(all.body.data.totalShipmentsThisMonth).toBe(ORG_A_SHIPMENTS + ORG_B_SHIPMENTS);
    });
  });

  it('401s without a token', async () => {
    expect((await request(app).get(SUMMARY)).status).toBe(401);
  });

  it.each([UserRole.VIEWER, UserRole.DRIVER, UserRole.CUSTOMER])('403s for %s', async role => {
    expect((await getSummary(role, ORG_A)).status).toBe(403);
  });

  it('400s on an unknown query parameter', async () => {
    expect((await getSummary(UserRole.ADMIN, ORG_A, { orgId: ORG_B })).status).toBe(400);
  });
});
