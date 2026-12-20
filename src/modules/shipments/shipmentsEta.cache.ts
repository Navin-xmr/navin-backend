import { ResilientRedisCache } from '../../infra/redis/resilientCache.js';

const SHIPMENT_ETA_CACHE_PREFIX = 'shipments:eta:';
const SHIPMENT_ETA_CACHE_TTL_SECONDS = 300;
const SHIPMENT_ETA_CACHE_COOLDOWN_MS = 30_000;

const shipmentsEtaCache = new ResilientRedisCache({
  name: 'shipments-eta',
  cooldownMs: SHIPMENT_ETA_CACHE_COOLDOWN_MS,
});

type EtaConfidence = 'LOW' | 'MEDIUM' | 'HIGH';

export type ShipmentEtaPayload =
  | {
      estimatedArrival: string;
      distanceRemaining: number;
      averageSpeed: number;
      confidence: EtaConfidence;
    }
  | {
      estimatedArrival: null;
      reason: string;
    };

export function shipmentEtaCacheKey(shipmentId: string): string {
  return `${SHIPMENT_ETA_CACHE_PREFIX}${shipmentId}`;
}

export async function readShipmentEtaCache(shipmentId: string): Promise<ShipmentEtaPayload | null> {
  return shipmentsEtaCache.run<ShipmentEtaPayload | null>(null, async client => {
    const value = await client.get(shipmentEtaCacheKey(shipmentId));
    if (!value) {
      return null;
    }

    return JSON.parse(value) as ShipmentEtaPayload;
  });
}

export async function writeShipmentEtaCache(
  shipmentId: string,
  payload: ShipmentEtaPayload
): Promise<void> {
  await shipmentsEtaCache.run<void>(undefined, async client => {
    await client.set(
      shipmentEtaCacheKey(shipmentId),
      JSON.stringify(payload),
      'EX',
      SHIPMENT_ETA_CACHE_TTL_SECONDS
    );
  });
}

export async function invalidateShipmentEtaCache(shipmentId: string): Promise<void> {
  await shipmentsEtaCache.run<void>(undefined, async client => {
    await client.del(shipmentEtaCacheKey(shipmentId));
  });
}
