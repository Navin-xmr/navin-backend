import { Worker, type Job } from 'bullmq';
import { getBullMQConnection } from '../infra/redis/connection.js';
import { notifyShipmentUsers } from '../infra/notifications/notify.js';
import type { AlertPayload } from '../services/queue.service.js';
import { logger } from '../shared/logger/logger.js';

/** Persists and fans out a shipment alert through the notification pipeline. */
export async function processAlert(job: Job<AlertPayload>): Promise<void> {
  const { type, message } = job.data;
  if (!('shipmentId' in job.data)) {
    logger.warn(
      { alertType: type },
      'Alert has no shipment recipient; skipping notification dispatch'
    );
    return;
  }
  const { shipmentId } = job.data;
  await notifyShipmentUsers(shipmentId, {
    type: 'shipments',
    title: 'Shipment alert',
    description: message,
  });
  logger.info({ shipmentId, alertType: type }, 'Shipment alert notification dispatched');
}

/** Starts the BullMQ consumer for queued alerts. */
export function startAlertWorker(): Worker<AlertPayload> {
  const worker = new Worker<AlertPayload>('alert_queue', processAlert, {
    connection: getBullMQConnection(),
  });

  worker.on('failed', (job, err) => {
    logger.error({ jobId: job?.id, err }, 'Alert worker job failed');
  });

  return worker;
}
