import { Queue } from 'bullmq';
import { config } from '../../config/index.js';
import { getBullMQConnection } from './connection.js';
import type {
  ChainWebhookDeadLetterData,
  ChainWebhookJobData,
} from '../../shared/types/chainWebhook.js';
import { CHAIN_WEBHOOK_RETRY_POLICY } from '../../shared/types/chainWebhook.js';

type TransactionQueueLike = Pick<Queue, 'add' | 'close' | 'getJobCounts'>;
type ChainWebhookQueueLike = Pick<Queue<ChainWebhookJobData>, 'add' | 'close'>;
type ChainWebhookDeadLetterQueueLike = Pick<Queue<ChainWebhookDeadLetterData>, 'add' | 'close'>;
export type AlertQueuePayload = {
  shipmentId?: string;
  type: string;
  severity?: string;
  message: string;
  cursor?: string;
  contractId?: string;
};
type AlertQueueLike = Pick<Queue<AlertQueuePayload>, 'add' | 'close'>;
let transactionQueue: TransactionQueueLike | null = null;
let chainWebhookQueue: ChainWebhookQueueLike | null = null;
let chainWebhookDeadLetterQueue: ChainWebhookDeadLetterQueueLike | null = null;
let alertQueue: AlertQueueLike | null = null;

function isTestEnv(): boolean {
  // See connection.ts — JEST_WORKER_ID survives suites that mutate NODE_ENV.
  return process.env.NODE_ENV === 'test' || typeof process.env.JEST_WORKER_ID !== 'undefined';
}

export function getTransactionQueue(): TransactionQueueLike {
  if (!transactionQueue) {
    if (isTestEnv()) {
      transactionQueue = {
        add: (async () => ({ id: 'test-job-id' })) as unknown as Queue['add'],
        close: (async () => undefined) as unknown as Queue['close'],
        getJobCounts: (async () => ({})) as unknown as Queue['getJobCounts'],
      };
      return transactionQueue;
    }
    transactionQueue = new Queue('transaction_queue', {
      connection: {
        host: new URL(config.redisUrl).hostname,
        port: parseInt(new URL(config.redisUrl).port || '6379'),
      },
    }) as TransactionQueueLike;
  }
  return transactionQueue;
}

/** Returns the shared BullMQ queue used for producing shipment alerts. */
export function getAlertQueue(): AlertQueueLike {
  if (!alertQueue) {
    if (isTestEnv()) {
      alertQueue = {
        add: (async () => ({ id: 'test-alert-job' })) as unknown as Queue<AlertQueuePayload>['add'],
        close: (async () => undefined) as unknown as Queue['close'],
      };
      return alertQueue;
    }
    alertQueue = new Queue<AlertQueuePayload>('alert_queue', {
      connection: getBullMQConnection(),
    });
  }
  return alertQueue;
}

export function getChainWebhookQueue(): ChainWebhookQueueLike {
  if (!chainWebhookQueue) {
    if (isTestEnv()) {
      chainWebhookQueue = {
        add: (async () => ({
          id: 'test-chain-webhook-job',
        })) as unknown as Queue<ChainWebhookJobData>['add'],
        close: (async () => undefined) as unknown as Queue['close'],
      };
      return chainWebhookQueue;
    }
    chainWebhookQueue = new Queue<ChainWebhookJobData>('chain_webhook_queue', {
      connection: {
        host: new URL(config.redisUrl).hostname,
        port: parseInt(new URL(config.redisUrl).port || '6379'),
      },
    });
  }
  return chainWebhookQueue;
}

function getChainWebhookDeadLetterQueue(): ChainWebhookDeadLetterQueueLike {
  if (!chainWebhookDeadLetterQueue) {
    if (isTestEnv()) {
      chainWebhookDeadLetterQueue = {
        add: (async () => ({
          id: 'test-chain-webhook-dead-letter',
        })) as unknown as Queue<ChainWebhookDeadLetterData>['add'],
        close: (async () => undefined) as unknown as Queue['close'],
      };
      return chainWebhookDeadLetterQueue;
    }
    chainWebhookDeadLetterQueue = new Queue<ChainWebhookDeadLetterData>(
      'chain_webhook_dead_letter_queue',
      {
        connection: {
          host: new URL(config.redisUrl).hostname,
          port: parseInt(new URL(config.redisUrl).port || '6379'),
        },
      }
    );
  }
  return chainWebhookDeadLetterQueue;
}

export async function pushChainWebhookJob(data: ChainWebhookJobData): Promise<void> {
  const eventKey = data.eventId.replace(/[^a-zA-Z0-9_-]/g, '-');
  await getChainWebhookQueue().add('deliver_chain_webhook', data, {
    jobId: `chain-${data.subscriptionId}-${eventKey}`,
    ...CHAIN_WEBHOOK_RETRY_POLICY,
    removeOnComplete: true,
    removeOnFail: false,
  });
}

export async function pushChainWebhookDeadLetter(data: ChainWebhookDeadLetterData): Promise<void> {
  const eventKey = data.job.eventId.replace(/[^a-zA-Z0-9_-]/g, '-');
  await getChainWebhookDeadLetterQueue().add('chain_webhook_dead_letter', data, {
    jobId: `dead-${data.job.subscriptionId}-${eventKey}`,
    removeOnComplete: false,
    removeOnFail: false,
  });
}

/** Quits queue clients/queues. Safe to call when nothing was created. */
export async function disconnectQueueRedis(): Promise<void> {
  for (const queue of [chainWebhookQueue, chainWebhookDeadLetterQueue, alertQueue]) {
    if (queue) {
      try {
        await queue.close();
      } catch {
        // Ignore teardown errors.
      }
    }
  }
  chainWebhookQueue = null;
  chainWebhookDeadLetterQueue = null;
  alertQueue = null;
  if (transactionQueue) {
    try {
      await transactionQueue.close();
    } catch {
      // Ignore teardown errors.
    }
    transactionQueue = null;
  }
}

/** Adds an alert to the BullMQ queue consumed by `alert.worker.ts`. */
export async function pushAlertJob(anomaly: AlertQueuePayload): Promise<void> {
  await getAlertQueue().add('alert', anomaly);
}

export async function pushStellarAnchorJob(data: {
  telemetryId: string;
  shipmentId: string;
  dataHash: string;
}) {
  const queue = getTransactionQueue();
  await queue.add('anchor_telemetry', data, {
    attempts: 3,
    backoff: {
      type: 'exponential',
      delay: 2000,
    },
  });
}

export async function pushStellarProofAnchorJob(data: {
  shipmentId: string;
  dataHash: string;
  canonicalPayload: Record<string, unknown>;
}): Promise<void> {
  await getTransactionQueue().add('anchor_proof', data, {
    jobId: `proof-${data.shipmentId}-${data.dataHash}`,
    attempts: 5,
    backoff: { type: 'exponential', delay: 2000 },
    removeOnComplete: true,
    removeOnFail: false,
  });
}
