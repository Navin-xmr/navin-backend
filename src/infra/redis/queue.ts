import { Queue } from 'bullmq';
import { getBullMQConnection } from './connection.js';
import type {
  ChainWebhookDeadLetterData,
  ChainWebhookJobData,
} from '../../shared/types/chainWebhook.js';
import { CHAIN_WEBHOOK_RETRY_POLICY } from '../../shared/types/chainWebhook.js';
import type { AnomalySeverity, AnomalyType } from '../../shared/types/anomaly.js';

type TransactionQueueLike = Pick<Queue, 'add' | 'close' | 'getJobCounts'>;
type ChainWebhookQueueLike = Pick<Queue<ChainWebhookJobData>, 'add' | 'close'>;
type ChainWebhookDeadLetterQueueLike = Pick<Queue<ChainWebhookDeadLetterData>, 'add' | 'close'>;
/** Every job shape carried by `alert_queue` and consumed by `alert.worker.ts`. */
export type AlertPayload =
  | {
      type:
        | 'ANOMALY'
        | 'STATUS_CHANGE'
        | 'CHAIN_SUBMISSION_FAILURES'
        | 'CHAIN_SPEC_DRIFT'
        | 'CHAIN_INDEXER_STALLED'
        | 'CHAIN_RECONCILIATION_MISMATCH'
        | 'CHAIN_LOW_BALANCE'
        | 'CHAIN_DEAD_LETTER_GROWTH';
      message: string;
      shipmentId: string;
    }
  | {
      type: AnomalyType;
      severity: AnomalySeverity;
      message: string;
      shipmentId: string;
    }
  | {
      type: 'INDEXER_MALFORMED_EVENT';
      message: string;
      cursor: string;
      contractId: string;
    };
type AlertQueueLike = Pick<Queue<AlertPayload>, 'add' | 'close'>;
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
      connection: getBullMQConnection(),
    }) as TransactionQueueLike;
  }
  return transactionQueue;
}

/** Returns the shared BullMQ queue used for producing shipment alerts. */
export function getAlertQueue(): AlertQueueLike {
  if (!alertQueue) {
    if (isTestEnv()) {
      alertQueue = {
        add: (async () => ({ id: 'test-alert-job' })) as unknown as Queue<AlertPayload>['add'],
        close: (async () => undefined) as unknown as Queue['close'],
      };
      return alertQueue;
    }
    alertQueue = new Queue<AlertPayload>('alert_queue', {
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
      connection: getBullMQConnection(),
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
        connection: getBullMQConnection(),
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
export async function pushAlertJob(alert: AlertPayload): Promise<void> {
  await getAlertQueue().add('alert', alert);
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
