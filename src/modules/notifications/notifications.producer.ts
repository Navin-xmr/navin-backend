import { Types } from 'mongoose';
import {
  NotificationModel,
  type INotification,
  type NotificationType,
} from './notifications.model.js';
import {
  NotificationPreferenceModel,
  type NotificationEvent,
} from './notification-preferences.model.js';

/** Fields a producer supplies for an inbox notification. */
export interface NotificationInput {
  type: NotificationType;
  title: string;
  description: string;
  /** Preference event this notification belongs to; omit for alerts users cannot opt out of. */
  event?: NotificationEvent;
  shipmentId?: string;
  trackingNumber?: string;
  link?: string;
}

/**
 * Drops users who opted out of `event`: they have preferences for it and none
 * of them is enabled. Users without preferences keep the default (notified).
 */
async function filterOptedOutUsers(userIds: string[], event?: NotificationEvent) {
  if (!event || userIds.length === 0) return userIds;

  const prefs = await NotificationPreferenceModel.find({
    userId: { $in: userIds.map(id => new Types.ObjectId(id)) },
    event,
  })
    .select({ userId: 1, enabled: 1 })
    .lean<{ userId: Types.ObjectId; enabled: boolean }[]>();

  const enabledByUser = new Map<string, boolean>();
  for (const pref of prefs) {
    const id = pref.userId.toString();
    enabledByUser.set(id, (enabledByUser.get(id) ?? false) || pref.enabled);
  }

  return userIds.filter(id => enabledByUser.get(id) !== false);
}

/**
 * Persists one inbox notification per recipient, honouring notification
 * preferences. Delivery (socket / SSE) is left to the caller.
 *
 * @returns The created notifications as plain objects.
 */
export async function createNotificationsService(
  userIds: string[],
  input: NotificationInput
): Promise<INotification[]> {
  const recipients = await filterOptedOutUsers([...new Set(userIds)], input.event);
  if (recipients.length === 0) return [];

  const timestamp = new Date();
  const docs = await NotificationModel.insertMany(
    recipients.map(userId => ({
      userId: new Types.ObjectId(userId),
      type: input.type,
      title: input.title,
      description: input.description,
      timestamp,
      isRead: false,
      ...(input.shipmentId && { shipmentId: new Types.ObjectId(input.shipmentId) }),
      ...(input.trackingNumber && { trackingNumber: input.trackingNumber }),
      ...(input.link && { link: input.link }),
    }))
  );

  return docs.map(doc => doc.toObject() as INotification);
}
