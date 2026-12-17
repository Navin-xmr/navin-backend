/**
 * Shared type definitions for the real-time events polling module.
 *
 * `RealtimeEvent` is the canonical shape stored in Redis and returned by
 * GET /api/events/poll.  It is a discriminated union keyed on `type` so
 * the frontend can narrow the payload with a simple switch/if check.
 */

import {
  SOCKET_EVENTS,
  type TelemetryUpdatePayload,
  type AnomalyAlertPayload,
  type StatusUpdatePayload,
  type SettlementStatusPayload,
} from '../../shared/types/socketEvents.js';

/**
 * Added when the event is recorded: `publishedAt` (epoch ms) drives the
 * `since` cursor and `organizationIds` (the shipment's owning organizations)
 * scopes the event to its tenants. `organizationIds` is stripped before events
 * are returned to clients.
 */
type WithPublishedAt = { publishedAt: number; organizationIds: string[] };

/**
 * Discriminants come from `SOCKET_EVENTS` so the polling payload cannot drift
 * away from the names the Socket.io/SSE emitters actually publish.
 */
export type RealtimeEvent =
  | ({ type: typeof SOCKET_EVENTS.LOCATION_UPDATE } & TelemetryUpdatePayload & WithPublishedAt)
  // AnomalyAlertPayload has its own `type` (the anomaly kind), which would clash
  // with the event discriminant, so it is carried as `anomalyType` here.
  | ({
      type: typeof SOCKET_EVENTS.ANOMALY_DETECTED;
      anomalyType: AnomalyAlertPayload['type'];
    } & Omit<AnomalyAlertPayload, 'type'> &
      WithPublishedAt)
  | ({ type: typeof SOCKET_EVENTS.SHIPMENT_STATUS } & StatusUpdatePayload & WithPublishedAt)
  | ({ type: typeof SOCKET_EVENTS.SETTLEMENT_STATUS } & SettlementStatusPayload & WithPublishedAt);

/** A realtime event as emitted, before `publishedAt` / `organizationIds` are added. */
export type RealtimeEventInput = RealtimeEvent extends infer E
  ? E extends RealtimeEvent
    ? Omit<E, keyof WithPublishedAt>
    : never
  : never;

/** A realtime event as returned by `GET /api/events/poll`. */
export type PolledRealtimeEvent = RealtimeEvent extends infer E
  ? E extends RealtimeEvent
    ? Omit<E, 'organizationIds'>
    : never
  : never;
