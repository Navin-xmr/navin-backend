import type { Response } from 'express';

import { getRecentEventsSince } from '../../infra/redis/recentEvents.js';
import { registerSseClient } from '../../infra/sse/sseHub.js';
import { AppError, ErrorCodes } from '../../shared/http/errors.js';
import type { PolledRealtimeEvent } from './events.types.js';

/**
 * Returns the real-time events for the caller's organization that occurred after `since`.
 *
 * Delegates to the Redis recent-events store.  Returns an empty array when no
 * events are available — this is the expected happy-path for an up-to-date client.
 * Only events tagged with `organizationId` are returned (tenant scoping), and the
 * internal `organizationIds` tag is removed from the response.
 *
 * @param since - Only events with publishedAt > since.getTime() are returned, so a
 *   client that passes the newest `publishedAt` it has seen gets no duplicates.
 * @param organizationId - Caller's organization; without one, nothing is returned.
 * @throws {AppError} ERR_EVENTS_POLL_FAILED (502) when the Redis read fails.
 */
export async function pollEventsSince(
  since: Date,
  organizationId: string | undefined
): Promise<PolledRealtimeEvent[]> {
  if (!organizationId) return [];
  try {
    const events = await getRecentEventsSince(since.getTime());
    return events
      .filter(event => event.organizationIds?.includes(organizationId))
      .map(({ organizationIds: _organizationIds, ...event }) => event as PolledRealtimeEvent);
  } catch (err) {
    throw new AppError(
      502,
      'Failed to retrieve recent events from the event store',
      ErrorCodes.EVENTS_POLL_FAILED,
      err
    );
  }
}

/**
 * Opens a user-scoped SSE stream. The connection stays open until the client disconnects.
 */
export function subscribeUserToEvents(userId: string, res: Response): void {
  registerSseClient(userId, res);
}
