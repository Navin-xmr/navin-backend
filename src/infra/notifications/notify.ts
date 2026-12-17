/**
 * Notification producers: persist inbox notifications and deliver them over
 * SSE and (when a socket emitter is passed) Socket.IO `notification:new`.
 *
 * Everything here is best-effort and never throws, so a Mongo, Redis or socket
 * failure cannot break the request path that triggered the notification.
 */

import {
  createNotificationsService,
  type NotificationInput,
} from '../../modules/notifications/notifications.producer.js';
import { logger } from '../../shared/logger/logger.js';
import type { NotificationPayload } from '../../shared/types/socketEvents.js';
import { fanoutNotificationToUser, getUserIdsForShipment } from '../sse/fanout.js';

/** Socket emitter for `notification:new` (io.ts `emitNotificationNew`). */
export type NotificationSocketEmitter = (recipientId: string, payload: NotificationPayload) => void;

/**
 * Persists a notification for each user and delivers it in real time.
 */
export async function notifyUsers(
  userIds: string[],
  input: NotificationInput,
  emitSocket?: NotificationSocketEmitter
): Promise<void> {
  try {
    const created = await createNotificationsService(userIds, input);

    for (const notification of created) {
      const userId = notification.userId.toString();
      const id = notification._id.toString();
      const timestamp = notification.timestamp.toISOString();
      try {
        fanoutNotificationToUser(userId, {
          id,
          type: notification.type,
          title: notification.title,
          description: notification.description,
          timestamp,
          isRead: notification.isRead,
        });
        emitSocket?.(userId, {
          notificationId: id,
          recipientId: userId,
          type: notification.type,
          title: notification.title,
          body: notification.description,
          ...(input.shipmentId && { referenceId: input.shipmentId, referenceType: 'SHIPMENT' }),
          timestamp,
          read: notification.isRead,
        });
      } catch (err) {
        logger.error({ err, notificationId: id }, 'notifications: real-time delivery failed');
      }
    }
  } catch (err) {
    logger.error({ err, type: input.type }, 'notifications: failed to create notifications');
  }
}

/**
 * Notifies every user of the organizations that own the shipment.
 */
export async function notifyShipmentUsers(
  shipmentId: string,
  input: Omit<NotificationInput, 'shipmentId'>,
  emitSocket?: NotificationSocketEmitter
): Promise<void> {
  try {
    const userIds = await getUserIdsForShipment(shipmentId);
    await notifyUsers(userIds, { ...input, shipmentId }, emitSocket);
  } catch (err) {
    logger.error({ err, shipmentId }, 'notifications: failed to resolve shipment recipients');
  }
}
