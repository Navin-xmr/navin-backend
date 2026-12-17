/**
 * Producer side of the polling fallback (`GET /api/events/poll`).
 *
 * Every live shipment-scoped emit (`location:update`, `shipment:status`,
 * `anomaly:detected`, `settlement:status`) is also recorded in the Redis
 * `recent_events` list, tagged with the shipment's owning organizations so the
 * poll endpoint only returns events to those tenants.
 */

import { Shipment } from '../../modules/shipments/shipments.model.js';
import { logger } from '../../shared/logger/logger.js';
import type { RealtimeEventInput } from '../../modules/events/events.types.js';
import { pushRecentEvent } from './recentEvents.js';

async function getShipmentOrganizationIds(shipmentId: string): Promise<string[]> {
  const shipment = await Shipment.findById(shipmentId)
    .select({ enterpriseId: 1, logisticsId: 1 })
    .lean<{
      enterpriseId?: { toString: () => string } | string;
      logisticsId?: { toString: () => string } | string;
    }>();

  if (!shipment) return [];

  return [
    ...new Set(
      [shipment.enterpriseId, shipment.logisticsId]
        .filter((id): id is { toString: () => string } | string => Boolean(id))
        .map(id => id.toString())
    ),
  ];
}

/**
 * Records a shipment-scoped realtime event for polling clients.
 *
 * Fire-and-forget safe: never throws, so a Mongo/Redis failure cannot break the
 * request path that emitted the event. Events for shipments without an owning
 * organization are dropped, since no tenant could be allowed to read them.
 */
export async function recordShipmentEvent(
  shipmentId: string,
  event: RealtimeEventInput
): Promise<void> {
  try {
    const organizationIds = await getShipmentOrganizationIds(shipmentId);
    if (organizationIds.length === 0) return;

    await pushRecentEvent({ ...event, organizationIds, publishedAt: Date.now() });
  } catch (err) {
    logger.error({ err, shipmentId, type: event.type }, 'recentEvents: failed to record event');
  }
}
