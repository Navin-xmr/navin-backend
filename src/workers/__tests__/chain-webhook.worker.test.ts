import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { Job } from 'bullmq';
import type { ChainWebhookJobData } from '../../shared/types/chainWebhook.js';

let processJob: ((job: Job<ChainWebhookJobData>) => Promise<void>) | undefined;
const deliverChainWebhookMock = jest.fn<(data: ChainWebhookJobData) => Promise<void>>();
const workerOnMock = jest.fn();
const workerConstructorMock = jest
  .fn()
  .mockImplementation(
    (_queueName: string, processor: (job: Job<ChainWebhookJobData>) => Promise<void>) => {
      processJob = processor;
      return { on: workerOnMock };
    }
  );

jest.resetModules();
await jest.unstable_mockModule('bullmq', () => ({
  Worker: workerConstructorMock,
}));
await jest.unstable_mockModule('../../config/index.js', () => ({
  config: { mongoUri: 'mongodb://localhost/test', redisUrl: 'redis://localhost:6379' },
}));
await jest.unstable_mockModule('../../infra/mongo/connection.js', () => ({
  connectMongo: jest.fn(),
  disconnectMongo: jest.fn(),
}));
await jest.unstable_mockModule('../../infra/redis/connection.js', () => ({
  disconnectRedis: jest.fn(),
  getBullMQConnection: () => ({ host: 'localhost', port: 6379 }),
}));
await jest.unstable_mockModule('../../infra/redis/queue.js', () => ({
  disconnectQueueRedis: jest.fn(),
  pushChainWebhookDeadLetter: jest.fn(),
}));
await jest.unstable_mockModule('../../modules/webhooks/chainWebhook.service.js', () => ({
  deliverChainWebhook: deliverChainWebhookMock,
}));
await jest.unstable_mockModule('../../shared/logger/logger.js', () => ({
  logger: { error: jest.fn(), info: jest.fn() },
}));

const { startChainWebhookWorker } = await import('../chain-webhook.worker.js');

describe('chain webhook worker', () => {
  beforeEach(() => {
    processJob = undefined;
    workerConstructorMock.mockClear();
    workerOnMock.mockClear();
    deliverChainWebhookMock.mockReset();
    deliverChainWebhookMock.mockResolvedValue(undefined);
  });

  it('consumes and completes queued deliveries through the BullMQ processor', async () => {
    const worker = startChainWebhookWorker();
    const job: ChainWebhookJobData = {
      subscriptionId: '507f1f77bcf86cd799439011',
      eventId: '0002200479567253504-0000000001',
      payload: {
        eventId: '0002200479567253504-0000000001',
        eventName: 'anchor',
        shipmentReference: 'NVN-123456',
        txHash: 'a'.repeat(64),
        ledger: 42,
        schemaVersion: 1,
        occurredAt: '2026-09-27T10:15:30Z',
      },
    };

    await processJob?.({ data: job } as Job<ChainWebhookJobData>);

    expect(workerConstructorMock).toHaveBeenCalledWith(
      'chain_webhook_queue',
      expect.any(Function),
      expect.objectContaining({ concurrency: 10 })
    );
    expect(deliverChainWebhookMock).toHaveBeenCalledWith(job);
    expect(worker).toBeDefined();
  });
});
