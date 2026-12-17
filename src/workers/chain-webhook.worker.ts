import '../loadEnv.js';
import { Worker, type Job } from 'bullmq';
import { pathToFileURL } from 'node:url';
import { connectMongo, disconnectMongo } from '../infra/mongo/connection.js';
import { disconnectQueueRedis, pushChainWebhookDeadLetter } from '../infra/redis/queue.js';
import { disconnectRedis, getBullMQConnection } from '../infra/redis/connection.js';
import { config } from '../config/index.js';
import { deliverChainWebhook } from '../modules/webhooks/chainWebhook.service.js';
import { logger } from '../shared/logger/logger.js';
import type {
  ChainWebhookDeadLetterData,
  ChainWebhookJobData,
} from '../shared/types/chainWebhook.js';
import { CHAIN_WEBHOOK_RETRY_POLICY } from '../shared/types/chainWebhook.js';

async function moveToDeadLetter(job: Job<ChainWebhookJobData>, error: Error): Promise<void> {
  const configuredAttempts = job.opts.attempts ?? CHAIN_WEBHOOK_RETRY_POLICY.attempts;
  if (job.attemptsMade < configuredAttempts) return;

  const deadLetter: ChainWebhookDeadLetterData = {
    job: job.data,
    attemptsMade: job.attemptsMade,
    errorMessage: error.message,
    failedAt: new Date().toISOString(),
  };
  try {
    await pushChainWebhookDeadLetter(deadLetter);
    logger.error(
      {
        metric: 'chain_webhook_delivery_dead_letter_total',
        jobId: job.id,
        subscriptionId: job.data.subscriptionId,
        eventName: job.data.payload.eventName,
        attemptsMade: job.attemptsMade,
      },
      'Chain webhook exhausted retries and was moved to the dead-letter queue'
    );
  } catch (deadLetterError) {
    logger.error(
      { jobId: job.id, err: deadLetterError },
      'Failed to persist chain webhook in the dead-letter queue'
    );
  }
}

async function processDelivery(job: Job<ChainWebhookJobData>): Promise<void> {
  await deliverChainWebhook(job.data);
}

/** Starts the BullMQ consumer; the standalone entrypoint owns its DB lifecycle. */
export function startChainWebhookWorker(): Worker<ChainWebhookJobData> {
  const worker = new Worker<ChainWebhookJobData>('chain_webhook_queue', processDelivery, {
    connection: getBullMQConnection(),
    concurrency: 10,
  });
  worker.on('failed', (job, error) => {
    if (job)
      void moveToDeadLetter(job, error).catch(err => {
        logger.error({ jobId: job.id, err }, 'Chain webhook dead-letter handler failed');
      });
  });
  worker.on('error', error => logger.error({ err: error }, 'Chain webhook worker error'));

  logger.info('Chain webhook delivery worker started');
  return worker;
}

async function runStandalone(): Promise<void> {
  await connectMongo(config.mongoUri);
  const worker = startChainWebhookWorker();
  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Chain webhook worker shutting down');
    await worker.close();
    await disconnectQueueRedis();
    await disconnectRedis();
    await disconnectMongo();
  };
  process.once('SIGTERM', () => {
    void shutdown('SIGTERM').catch(err => {
      logger.error({ err }, 'Chain webhook worker shutdown failed');
      process.exitCode = 1;
    });
  });
  process.once('SIGINT', () => {
    void shutdown('SIGINT').catch(err => {
      logger.error({ err }, 'Chain webhook worker shutdown failed');
      process.exitCode = 1;
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runStandalone().catch(error => {
    logger.error({ err: error }, 'Failed to start chain webhook worker');
    process.exitCode = 1;
  });
}
