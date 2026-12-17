/**
 * #1140 — domain triggers persist inbox notifications (respecting preferences
 * and organization scoping), deliver them in real time, and the notifications
 * surface in GET /api/notifications.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, jest } from '@jest/globals';
import { createServer, type Server as HttpServer } from 'http';
import express from 'express';
import request from 'supertest';
import { Types } from 'mongoose';
import { redisMock, signToken } from './fixtures/factories.js';

jest.resetModules();
await jest.unstable_mockModule('../src/infra/redis/connection.js', () => redisMock());

const { NotificationModel } = await import('../src/modules/notifications/notifications.model.js');
const { NotificationPreferenceModel } =
  await import('../src/modules/notifications/notification-preferences.model.js');
const { Shipment } = await import('../src/modules/shipments/shipments.model.js');
const { UserModel } = await import('../src/modules/users/users.model.js');
const { notifyShipmentUsers, notifyUsers } = await import('../src/infra/notifications/notify.js');
const { notificationsRouter } =
  await import('../src/modules/notifications/notifications.routes.js');
const { errorMiddleware } = await import('../src/shared/http/errorMiddleware.js');
const io = await import('../src/infra/socket/io.js');

type StoredNotification = InstanceType<typeof NotificationModel>;

const memberA = new Types.ObjectId().toHexString();
const memberB = new Types.ObjectId().toHexString();
const outsider = new Types.ObjectId().toHexString();
const shipmentId = new Types.ObjectId().toHexString();

let store: StoredNotification[] = [];
let prefs: Array<{ userId: Types.ObjectId; event: string; enabled: boolean }> = [];

function chain<T>(result: T) {
  const query = {
    select: () => query,
    sort: () => query,
    skip: () => query,
    limit: () => query,
    lean: async () => result,
  };
  return query;
}

function installModelSpies() {
  jest.spyOn(NotificationModel, 'insertMany').mockImplementation((async (
    docs: Record<string, unknown>[]
  ) => {
    const created = docs.map(doc => new NotificationModel(doc));
    store.push(...created);
    return created;
  }) as unknown as typeof NotificationModel.insertMany);

  const forUser = (filter: { userId?: string }) =>
    store.filter(n => n.userId.toString() === filter.userId).map(n => n.toObject());
  jest
    .spyOn(NotificationModel, 'find')
    .mockImplementation(((filter: { userId?: string }) =>
      chain(forUser(filter))) as unknown as typeof NotificationModel.find);
  jest
    .spyOn(NotificationModel, 'countDocuments')
    .mockImplementation(((filter: { userId?: string }) =>
      Promise.resolve(
        forUser(filter).length
      )) as unknown as typeof NotificationModel.countDocuments);

  jest
    .spyOn(NotificationPreferenceModel, 'find')
    .mockImplementation(((filter: { event: string }) =>
      chain(
        prefs.filter(p => p.event === filter.event)
      )) as unknown as typeof NotificationPreferenceModel.find);

  jest.spyOn(Shipment, 'findById').mockImplementation((() =>
    chain({
      enterpriseId: new Types.ObjectId(),
      logisticsId: new Types.ObjectId(),
    })) as unknown as typeof Shipment.findById);
  jest
    .spyOn(UserModel, 'find')
    .mockImplementation((() =>
      chain([
        { _id: new Types.ObjectId(memberA) },
        { _id: new Types.ObjectId(memberB) },
      ])) as unknown as typeof UserModel.find);
}

function getInbox(userId: string) {
  const app = express();
  app.use('/api/notifications', notificationsRouter);
  app.use(errorMiddleware());
  const token = signToken({
    userId,
    role: 'VIEWER',
    organizationId: new Types.ObjectId().toHexString(),
  });
  return request(app).get('/api/notifications').set('Authorization', `Bearer ${token}`);
}

async function waitFor(check: () => boolean) {
  for (let i = 0; i < 50 && !check(); i++) await new Promise(r => setTimeout(r, 10));
}

describe('notification inbox producers (#1140)', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
    store = [];
    prefs = [];
    installModelSpies();
  });

  it('persists a notification for each member of the owning organizations and lists it in their inbox', async () => {
    const emitSocket = jest.fn();
    await notifyShipmentUsers(
      shipmentId,
      {
        type: 'shipments',
        event: 'status_changed',
        title: 'Shipment status updated',
        description: 'Shipment is now IN_TRANSIT',
      },
      emitSocket
    );

    expect(store).toHaveLength(2);
    expect(emitSocket).toHaveBeenCalledTimes(2);
    expect(emitSocket).toHaveBeenCalledWith(
      memberA,
      expect.objectContaining({
        title: 'Shipment status updated',
        referenceId: shipmentId,
        read: false,
      })
    );

    const res = await getInbox(memberA);
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0]).toMatchObject({
      type: 'shipments',
      title: 'Shipment status updated',
      description: 'Shipment is now IN_TRANSIT',
      isRead: false,
      shipmentId,
    });
    expect(res.body.meta.total).toBe(1);

    expect((await getInbox(outsider)).body.data).toEqual([]);
  });

  it('skips users who disabled the event on every channel', async () => {
    prefs = [
      { userId: new Types.ObjectId(memberA), event: 'status_changed', enabled: false },
      { userId: new Types.ObjectId(memberA), event: 'status_changed', enabled: false },
      { userId: new Types.ObjectId(memberB), event: 'status_changed', enabled: false },
      { userId: new Types.ObjectId(memberB), event: 'status_changed', enabled: true },
    ];

    await notifyShipmentUsers(shipmentId, {
      type: 'shipments',
      event: 'status_changed',
      title: 'Shipment status updated',
      description: 'Shipment is now IN_TRANSIT',
    });

    expect(store.map(n => n.userId.toString())).toEqual([memberB]);
  });

  it('never throws when persistence or delivery fails', async () => {
    jest.spyOn(NotificationModel, 'insertMany').mockRejectedValueOnce(new Error('mongo down'));
    const emitSocket = jest.fn();
    await expect(
      notifyUsers([memberA], { type: 'system', title: 't', description: 'd' }, emitSocket)
    ).resolves.toBeUndefined();
    expect(emitSocket).not.toHaveBeenCalled();

    const throwingEmitter = jest.fn(() => {
      throw new Error('socket down');
    });
    await expect(
      notifyUsers([memberA], { type: 'system', title: 't', description: 'd' }, throwingEmitter)
    ).resolves.toBeUndefined();
    expect(store).toHaveLength(1);
  });

  describe('socket emitters trigger notifications', () => {
    let server: HttpServer;

    beforeAll(() => {
      server = createServer();
      io.initSocketIO(server);
    });

    afterAll(async () => {
      await io.closeSocketIO();
      server.close();
    });

    it('shipment status change, anomaly and settlement update each create inbox notifications', async () => {
      const timestamp = new Date().toISOString();
      io.emitStatusUpdate(shipmentId, { shipmentId, status: 'DELIVERED', timestamp });
      io.emitAnomalyDetected(shipmentId, {
        anomalyId: 'a1',
        shipmentId,
        type: 'TEMPERATURE_EXCEEDED',
        severity: 'HIGH',
        message: 'Temperature above threshold',
        timestamp,
        resolved: false,
      });
      io.emitPaymentStatusChange(shipmentId, {
        paymentId: 'p1',
        shipmentId,
        oldStatus: 'PENDING',
        newStatus: 'COMPLETED',
        amount: 100,
        timestamp,
      });

      await waitFor(() => store.length === 6);
      const forA = store.filter(n => n.userId.toString() === memberA);
      expect(forA.map(n => [n.type, n.title]).sort()).toEqual([
        ['settlements', 'Settlement updated'],
        ['shipments', 'Anomaly detected'],
        ['shipments', 'Shipment status updated'],
      ]);
    });
  });
});
