import { Types } from 'mongoose';
import { Shipment } from '../../modules/shipments/shipments.model.js';
import { UserModel } from '../../modules/users/users.model.js';
import { publishToUser } from './sseHub.js';
import { logger } from '../../shared/logger/logger.js';
import type {
  AnomalyDetectedRealtimeEvent,
  LocationUpdateRealtimeEvent,
  NotificationRealtimeEvent,
  RealtimeEvent,
  SettlementStatusRealtimeEvent,
  ShipmentMilestoneRealtimeEvent,
  ShipmentStatusEvent,
  ShipmentStatusRealtimeEvent,
} from '../../shared/types/realtimeEvents.js';
import type {
  AnomalyAlertPayload,
  PaymentStatusPayload,
  StatusUpdatePayload,
  TelemetryUpdatePayload,
} from '../../shared/types/socketEvents.js';

export const DEFAULT_FANOUT_CACHE_TTL_MS = 30_000;
export const DEFAULT_FANOUT_CACHE_MAX_ENTRIES = 1_000;

interface ShipmentFanoutCacheEntry {
  userIds: string[];
  orgIds: string[];
  expiresAt: number;
}

const shipmentFanoutCache = new Map<string, ShipmentFanoutCacheEntry>();
const inFlightLookups = new Map<string, Promise<string[]>>();

/** Evicts cached recipient user IDs for a specific shipment (e.g., on participant change). */
export function invalidateShipmentFanoutCache(shipmentId: string): void {
  shipmentFanoutCache.delete(shipmentId);
}

/** Evicts all cached shipment entries referencing an organization (e.g., on org membership change). */
export function invalidateOrganizationFanoutCache(organizationId: string): void {
  for (const [shipmentId, entry] of shipmentFanoutCache.entries()) {
    if (entry.orgIds.includes(organizationId)) {
      shipmentFanoutCache.delete(shipmentId);
    }
  }
}

/** Clears all cached shipment fan-out entries. */
export function clearShipmentFanoutCache(): void {
  shipmentFanoutCache.clear();
  inFlightLookups.clear();
}

function setCachedRecipients(
  shipmentId: string,
  orgIds: string[],
  userIds: string[],
  ttlMs: number
): void {
  if (ttlMs <= 0) return;
  if (
    shipmentFanoutCache.size >= DEFAULT_FANOUT_CACHE_MAX_ENTRIES &&
    !shipmentFanoutCache.has(shipmentId)
  ) {
    const oldestKey = shipmentFanoutCache.keys().next().value;
    if (oldestKey !== undefined) {
      shipmentFanoutCache.delete(oldestKey);
    }
  }
  shipmentFanoutCache.set(shipmentId, {
    orgIds,
    userIds,
    expiresAt: Date.now() + ttlMs,
  });
}

/** User ids of every member of the organizations that own the shipment. */
export async function getUserIdsForShipment(
  shipmentId: string,
  options: { ttlMs?: number; bypassCache?: boolean } = {}
): Promise<string[]> {
  const ttlMs = options.ttlMs ?? DEFAULT_FANOUT_CACHE_TTL_MS;
  const now = Date.now();

  if (!options.bypassCache) {
    const cached = shipmentFanoutCache.get(shipmentId);
    if (cached && cached.expiresAt > now) {
      return [...cached.userIds];
    }
    if (cached) {
      shipmentFanoutCache.delete(shipmentId);
    }

    const pending = inFlightLookups.get(shipmentId);
    if (pending) {
      return [...(await pending)];
    }
  }

  const lookup = (async (): Promise<string[]> => {
    const shipment = await Shipment.findById(shipmentId)
      .select({ enterpriseId: 1, logisticsId: 1 })
      .lean<{
        enterpriseId?: { toString: () => string } | string;
        logisticsId?: { toString: () => string } | string;
      }>();

    if (!shipment) {
      return [];
    }

    const orgIds = [shipment.enterpriseId, shipment.logisticsId]
      .filter((id): id is { toString: () => string } | string => Boolean(id))
      .map(id => id.toString());

    if (orgIds.length === 0) {
      setCachedRecipients(shipmentId, [], [], ttlMs);
      return [];
    }

    const users = await UserModel.find({
      organizationId: { $in: orgIds.map(id => new Types.ObjectId(id)) },
    })
      .select({ _id: 1 })
      .lean<{ _id: { toString: () => string } }[]>();

    const uniqueUserIds = [...new Set(users.map(user => user._id.toString()))];
    setCachedRecipients(shipmentId, orgIds, uniqueUserIds, ttlMs);
    return uniqueUserIds;
  })();

  if (!options.bypassCache) {
    inFlightLookups.set(shipmentId, lookup);
  }

  try {
    return [...(await lookup)];
  } finally {
    if (inFlightLookups.get(shipmentId) === lookup) {
      inFlightLookups.delete(shipmentId);
    }
  }
}

async function fanoutToShipmentUsers(
  shipmentId: string,
  buildEvent: () => RealtimeEvent | RealtimeEvent[]
): Promise<void> {
  const userIds = await getUserIdsForShipment(shipmentId);
  if (userIds.length === 0) {
    return;
  }

  const events = buildEvent();
  const eventList = Array.isArray(events) ? events : [events];

  for (const userId of userIds) {
    for (const event of eventList) {
      publishToUser(userId, event);
    }
  }
}

function mapShipmentStatus(status: StatusUpdatePayload['status']): ShipmentStatusEvent {
  if (status === 'CREATED') {
    return 'PENDING';
  }
  if (status === 'IN_TRANSIT') return 'IN_TRANSIT';
  if (status === 'DELIVERED' || status === 'SETTLEMENT_COMPLETED') return 'DELIVERED';
  if (status === 'CANCELLED') return 'CANCELLED';
  return 'IN_TRANSIT';
}

/**
 * Fans out shipment status and milestone SSE events to org members.
 */
export async function fanoutStatusUpdate(
  shipmentId: string,
  statusData: StatusUpdatePayload
): Promise<void> {
  await fanoutToShipmentUsers(shipmentId, () => {
    const events: RealtimeEvent[] = [
      {
        type: 'shipment:status',
        shipmentId,
        newStatus: mapShipmentStatus(statusData.status),
        timestamp:
          statusData.updatedAt instanceof Date
            ? statusData.updatedAt.toISOString()
            : typeof statusData.updatedAt === 'string'
              ? statusData.updatedAt
              : new Date().toISOString(),
      } satisfies ShipmentStatusRealtimeEvent,
    ];

    const milestones = statusData.milestones ?? [];
    const latestMilestone = milestones.at(-1);
    if (latestMilestone) {
      events.push({
        type: 'shipment:milestone',
        shipmentId,
        milestoneId: `${shipmentId}-${latestMilestone.name}-${String(latestMilestone.timestamp)}`,
        event: latestMilestone.name,
        txHash: latestMilestone.walletAddress ?? undefined,
      } satisfies ShipmentMilestoneRealtimeEvent);
    }

    return events;
  });
}

/**
 * Fans out anomaly detection SSE events to org members.
 */
export async function fanoutAnomalyDetected(
  shipmentId: string,
  anomaly: AnomalyAlertPayload
): Promise<void> {
  await fanoutToShipmentUsers(
    shipmentId,
    () =>
      ({
        type: 'anomaly:detected',
        shipmentId,
        anomalyType: anomaly.type,
        severity: anomaly.severity,
      }) satisfies AnomalyDetectedRealtimeEvent
  );
}

/**
 * Fans out location update SSE events to org members.
 */
export async function fanoutLocationUpdate(
  shipmentId: string,
  telemetry: TelemetryUpdatePayload
): Promise<void> {
  await fanoutToShipmentUsers(
    shipmentId,
    () =>
      ({
        type: 'location:update',
        shipmentId,
        lat: telemetry.latitude,
        lng: telemetry.longitude,
        timestamp: telemetry.timestamp,
      }) satisfies LocationUpdateRealtimeEvent
  );
}

/**
 * Fans out settlement status SSE events to org members.
 */
export async function fanoutSettlementStatus(
  shipmentId: string,
  payment: PaymentStatusPayload & { stellarTxHash?: string }
): Promise<void> {
  await fanoutToShipmentUsers(
    shipmentId,
    () =>
      ({
        type: 'settlement:status',
        settlementId: payment.paymentId,
        newStatus: payment.newStatus,
        txHash: payment.stellarTxHash,
      }) satisfies SettlementStatusRealtimeEvent
  );
}

/**
 * Publishes a notification SSE event to a specific user.
 */
export function fanoutNotificationToUser(
  userId: string,
  notification: NotificationRealtimeEvent['notification']
): void {
  publishToUser(userId, {
    type: 'notification:new',
    notification,
  } satisfies NotificationRealtimeEvent);
}

export async function safeFanout(
  label: string,
  shipmentId: string,
  fn: () => Promise<void>
): Promise<void> {
  try {
    await fn();
  } catch (err) {
    logger.error({ err, label, shipmentId }, 'SSE fan-out failed');
  }
}
