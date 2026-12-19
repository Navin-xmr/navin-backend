import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { Types } from 'mongoose';
import { Shipment } from '../src/modules/shipments/shipments.model.js';
import { UserModel } from '../src/modules/users/users.model.js';
import {
  clearShipmentFanoutCache,
  fanoutLocationUpdate,
  getUserIdsForShipment,
  invalidateOrganizationFanoutCache,
  invalidateShipmentFanoutCache,
} from '../src/infra/sse/fanout.js';

function mockShipmentAndUsers(
  shipments: Record<string, { enterpriseId: Types.ObjectId; logisticsId: Types.ObjectId }>,
  usersByCall: Array<Array<{ _id: Types.ObjectId }>>
) {
  const findByIdSpy = jest.spyOn(Shipment, 'findById').mockImplementation(((id: string) => {
    const lean = jest.fn<() => Promise<unknown>>().mockResolvedValue(shipments[id] ?? null);
    const select = jest.fn(() => ({ lean }));
    return { select };
  }) as unknown as typeof Shipment.findById);

  let userCall = 0;
  const userFindSpy = jest.spyOn(UserModel, 'find').mockImplementation((() => {
    const rows = usersByCall[Math.min(userCall, usersByCall.length - 1)] ?? [];
    userCall += 1;
    const lean = jest.fn<() => Promise<unknown>>().mockResolvedValue(rows);
    const select = jest.fn(() => ({ lean }));
    return { select };
  }) as unknown as typeof UserModel.find);

  return { findByIdSpy, userFindSpy };
}

describe('getUserIdsForShipment fanout caching and invalidation (#1160)', () => {
  afterEach(() => {
    clearShipmentFanoutCache();
    jest.restoreAllMocks();
  });

  it('reuses cached recipient user IDs across repeated telemetry events without re-querying DB', async () => {
    const orgA = new Types.ObjectId();
    const orgB = new Types.ObjectId();
    const user1 = new Types.ObjectId();
    const user2 = new Types.ObjectId();
    const shipmentId = new Types.ObjectId().toString();

    const { findByIdSpy, userFindSpy } = mockShipmentAndUsers(
      { [shipmentId]: { enterpriseId: orgA, logisticsId: orgB } },
      [[{ _id: user1 }, { _id: user2 }, { _id: user1 }]]
    );

    const first = await getUserIdsForShipment(shipmentId);
    await fanoutLocationUpdate(shipmentId, {
      latitude: 12.97,
      longitude: 77.59,
      timestamp: '2026-12-19T18:00:00Z',
    });
    const third = await getUserIdsForShipment(shipmentId);

    expect(first).toEqual([user1.toString(), user2.toString()]);
    expect(third).toEqual([user1.toString(), user2.toString()]);
    expect(findByIdSpy).toHaveBeenCalledTimes(1);
    expect(userFindSpy).toHaveBeenCalledTimes(1);
  });

  it('refreshes recipients after shipment invalidation or TTL expiry', async () => {
    const orgA = new Types.ObjectId();
    const orgB = new Types.ObjectId();
    const user1 = new Types.ObjectId();
    const user2 = new Types.ObjectId();
    const shipmentId = new Types.ObjectId().toString();

    const { findByIdSpy, userFindSpy } = mockShipmentAndUsers(
      { [shipmentId]: { enterpriseId: orgA, logisticsId: orgB } },
      [[{ _id: user1 }], [{ _id: user1 }, { _id: user2 }]]
    );

    const initial = await getUserIdsForShipment(shipmentId, { ttlMs: 10_000 });
    expect(initial).toEqual([user1.toString()]);

    invalidateShipmentFanoutCache(shipmentId);

    const updated = await getUserIdsForShipment(shipmentId, { ttlMs: 15 });
    expect(updated).toEqual([user1.toString(), user2.toString()]);
    expect(findByIdSpy).toHaveBeenCalledTimes(2);
    expect(userFindSpy).toHaveBeenCalledTimes(2);

    await new Promise(resolve => setTimeout(resolve, 25));
    await getUserIdsForShipment(shipmentId, { ttlMs: 10_000 });
    expect(findByIdSpy).toHaveBeenCalledTimes(3);
  });

  it('invalidates only shipments belonging to the modified organization', async () => {
    const orgA = new Types.ObjectId();
    const orgB = new Types.ObjectId();
    const orgC = new Types.ObjectId();
    const user1 = new Types.ObjectId();
    const ship1 = new Types.ObjectId().toString();
    const ship2 = new Types.ObjectId().toString();

    const { findByIdSpy } = mockShipmentAndUsers(
      {
        [ship1]: { enterpriseId: orgA, logisticsId: orgB },
        [ship2]: { enterpriseId: orgB, logisticsId: orgC },
      },
      [[{ _id: user1 }]]
    );

    await getUserIdsForShipment(ship1);
    await getUserIdsForShipment(ship2);
    expect(findByIdSpy).toHaveBeenCalledTimes(2);

    invalidateOrganizationFanoutCache(orgA.toString());

    await getUserIdsForShipment(ship2); // still cached
    expect(findByIdSpy).toHaveBeenCalledTimes(2);

    await getUserIdsForShipment(ship1); // re-queried
    expect(findByIdSpy).toHaveBeenCalledTimes(3);
  });
});
