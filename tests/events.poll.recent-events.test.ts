/**
 * #1139 — live domain events are recorded in `recent_events` and returned by
 * GET /api/events/poll, only to the organizations that own the shipment.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { Types } from 'mongoose';
import { redisMock, signToken } from './fixtures/factories.js';

// In-memory Redis with real list semantics for the recent-events store.
const lists = new Map<string, string[]>();
const base = redisMock();
const listClient = base.getRedisClient();
Object.assign(listClient, {
  lpush: async (key: string, ...values: string[]) => {
    const list = lists.get(key) ?? [];
    list.unshift(...[...values].reverse());
    lists.set(key, list);
    return list.length;
  },
  ltrim: async (key: string, start: number, stop: number) => {
    const list = lists.get(key) ?? [];
    lists.set(key, list.slice(start, stop === -1 ? undefined : stop + 1));
    return 'OK';
  },
  lindex: async (key: string, index: number) => {
    const list = lists.get(key) ?? [];
    return list.at(index) ?? null;
  },
  rpop: async (key: string) => (lists.get(key) ?? []).pop() ?? null,
  lrange: async (key: string) => [...(lists.get(key) ?? [])],
  pipeline: () => {
    const ops: Array<() => Promise<unknown>> = [];
    const pipe = {
      lpush: (key: string, ...values: string[]) => {
        ops.push(() => listClient.lpush(key, ...values));
        return pipe;
      },
      ltrim: (key: string, start: number, stop: number) => {
        ops.push(() =>
          (listClient.ltrim as (k: string, a: number, b: number) => Promise<unknown>)(
            key,
            start,
            stop
          )
        );
        return pipe;
      },
      exec: async () => {
        for (const op of ops) await op();
        return [];
      },
    };
    return pipe;
  },
});

jest.resetModules();
await jest.unstable_mockModule('../src/infra/redis/connection.js', () => base);

const { Shipment } = await import('../src/modules/shipments/shipments.model.js');
const { recordShipmentEvent } = await import('../src/infra/redis/shipmentRecentEvents.js');
const { eventsRouter } = await import('../src/modules/events/events.routes.js');
const { errorMiddleware } = await import('../src/shared/http/errorMiddleware.js');
const { SOCKET_EVENTS } = await import('../src/shared/types/socketEvents.js');

const enterpriseOrg = new Types.ObjectId().toHexString();
const logisticsOrg = new Types.ObjectId().toHexString();
const otherOrg = new Types.ObjectId().toHexString();
const shipmentId = new Types.ObjectId().toHexString();

function mockShipmentOwners(owners: { enterpriseId?: string; logisticsId?: string } | null) {
  jest.spyOn(Shipment, 'findById').mockReturnValue({
    select: () => ({ lean: async () => owners }),
  } as unknown as ReturnType<typeof Shipment.findById>);
}

function buildApp() {
  const app = express();
  app.use('/api/events', eventsRouter);
  app.use(errorMiddleware());
  return app;
}

function poll(organizationId: string | undefined, since: string) {
  const token = signToken({
    userId: new Types.ObjectId().toHexString(),
    role: 'VIEWER',
    organizationId,
  });
  return request(buildApp())
    .get('/api/events/poll')
    .query({ since })
    .set('Authorization', `Bearer ${token}`);
}

const statusEvent = {
  type: SOCKET_EVENTS.SHIPMENT_STATUS,
  shipmentId,
  status: 'IN_TRANSIT' as const,
  timestamp: new Date().toISOString(),
};

describe('recent events producers → GET /api/events/poll (#1139)', () => {
  beforeEach(() => {
    lists.clear();
    jest.restoreAllMocks();
    mockShipmentOwners({ enterpriseId: enterpriseOrg, logisticsId: logisticsOrg });
  });

  it('records a domain event and returns it to both owning organizations', async () => {
    const since = new Date(Date.now() - 1_000).toISOString();
    await recordShipmentEvent(shipmentId, statusEvent);

    for (const org of [enterpriseOrg, logisticsOrg]) {
      const res = await poll(org, since);
      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(1);
      expect(res.body.data[0]).toMatchObject({ ...statusEvent, publishedAt: expect.any(Number) });
      expect(res.body.data[0]).not.toHaveProperty('organizationIds');
    }
  });

  it('does not return events to other organizations or users without one', async () => {
    const since = new Date(Date.now() - 1_000).toISOString();
    await recordShipmentEvent(shipmentId, statusEvent);

    expect((await poll(otherOrg, since)).body.data).toEqual([]);
    expect((await poll(undefined, since)).body.data).toEqual([]);
  });

  it('separates tenants when the shared list holds events of both (#1129)', async () => {
    const since = new Date(Date.now() - 1_000).toISOString();
    const otherShipmentId = new Types.ObjectId().toHexString();
    await recordShipmentEvent(shipmentId, statusEvent);
    mockShipmentOwners({ enterpriseId: otherOrg });
    await recordShipmentEvent(otherShipmentId, { ...statusEvent, shipmentId: otherShipmentId });
    expect(lists.get('recent_events')).toHaveLength(2);

    const shipmentIds = async (org: string) =>
      (await poll(org, since)).body.data.map((e: { shipmentId: string }) => e.shipmentId);
    expect(await shipmentIds(enterpriseOrg)).toEqual([shipmentId]);
    expect(await shipmentIds(otherOrg)).toEqual([otherShipmentId]);
  });

  it('returns only newer events when the cursor advances, without duplicates', async () => {
    const since = new Date(Date.now() - 1_000).toISOString();
    await recordShipmentEvent(shipmentId, statusEvent);
    const first = await poll(enterpriseOrg, since);
    expect(first.body.data).toHaveLength(1);

    await new Promise(resolve => setTimeout(resolve, 5));
    await recordShipmentEvent(shipmentId, { ...statusEvent, status: 'DELIVERED' });

    const cursor = new Date(first.body.data[0].publishedAt).toISOString();
    const second = await poll(enterpriseOrg, cursor);
    expect(second.body.data).toHaveLength(1);
    expect(second.body.data[0].status).toBe('DELIVERED');

    const latest = new Date(second.body.data[0].publishedAt).toISOString();
    expect((await poll(enterpriseOrg, latest)).body.data).toEqual([]);
  });

  it('keeps the anomaly kind as anomalyType next to the event type', async () => {
    const since = new Date(Date.now() - 1_000).toISOString();
    await recordShipmentEvent(shipmentId, {
      type: SOCKET_EVENTS.ANOMALY_DETECTED,
      anomalyType: 'TEMPERATURE_EXCEEDED',
      anomalyId: new Types.ObjectId().toHexString(),
      shipmentId,
      severity: 'HIGH',
      message: 'Too hot',
      timestamp: new Date().toISOString(),
      resolved: false,
    });

    const [event] = (await poll(logisticsOrg, since)).body.data;
    expect(event).toMatchObject({
      type: SOCKET_EVENTS.ANOMALY_DETECTED,
      anomalyType: 'TEMPERATURE_EXCEEDED',
    });
  });

  it('drops events for unknown shipments and never throws on store errors', async () => {
    mockShipmentOwners(null);
    await expect(recordShipmentEvent(shipmentId, statusEvent)).resolves.toBeUndefined();
    expect(lists.get('recent_events') ?? []).toHaveLength(0);

    jest.spyOn(Shipment, 'findById').mockImplementation(() => {
      throw new Error('mongo down');
    });
    await expect(recordShipmentEvent(shipmentId, statusEvent)).resolves.toBeUndefined();
  });

  it('still requires authentication', async () => {
    const res = await request(buildApp()).get('/api/events/poll');
    expect(res.status).toBe(401);
  });
});
