import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';

/**
 * #1203 — importing a module that produces queue jobs must not construct a
 * BullMQ queue or open a Redis connection.
 *
 * `queue.ts` and `connection.ts` serve in-memory stubs whenever they detect
 * Jest, which would make these assertions vacuous. The suite therefore hides
 * the Jest markers and mocks the two client libraries instead, so the real
 * production code paths run without touching a socket.
 */
const add = jest.fn(async () => ({ id: 'job-1' }));
const close = jest.fn(async () => undefined);
const QueueMock = jest.fn(() => ({ add, close }));
const WorkerMock = jest.fn(() => ({ on: jest.fn(), close: jest.fn() }));
const RedisMock = jest.fn(() => ({ on: jest.fn(), quit: jest.fn(async () => 'OK') }));

const originalEnv = {
  NODE_ENV: process.env.NODE_ENV,
  JEST_WORKER_ID: process.env.JEST_WORKER_ID,
};

const PRODUCER_MODULES = [
  '../src/infra/redis/queue.js',
  '../src/services/chain-alerts.js',
  '../src/modules/payments/payments.reconciliation.js',
  '../src/modules/payments/payments.controller.js',
  '../src/modules/anomaly/anomaly.service.js',
  '../src/modules/shipments/shipments.controller.js',
  '../src/modules/telemetry/telemetry.controller.js',
  '../src/workers/alert.worker.js',
  '../src/workers/stellar-indexer.worker.js',
];

describe('queue producers have no import-time side effects (#1203)', () => {
  beforeAll(() => {
    delete process.env.JEST_WORKER_ID;
  });

  beforeEach(async () => {
    // tests/setup.ts resets NODE_ENV to "test" after every test.
    process.env.NODE_ENV = 'development';
    jest.resetModules();
    await jest.unstable_mockModule('bullmq', () => ({ Queue: QueueMock, Worker: WorkerMock }));
    await jest.unstable_mockModule('ioredis', () => ({ Redis: RedisMock, default: RedisMock }));
  });

  afterAll(() => {
    process.env.NODE_ENV = originalEnv.NODE_ENV;
    process.env.JEST_WORKER_ID = originalEnv.JEST_WORKER_ID;
  });

  it.each(PRODUCER_MODULES)('importing %s opens no queue or Redis connection', async modulePath => {
    await import(modulePath);

    expect(QueueMock).not.toHaveBeenCalled();
    expect(WorkerMock).not.toHaveBeenCalled();
    expect(RedisMock).not.toHaveBeenCalled();
  });

  it('creates alert_queue once, on first use, and recreates it after disconnect', async () => {
    const { disconnectQueueRedis, pushAlertJob } = await import('../src/infra/redis/queue.js');
    const alert = {
      type: 'INDEXER_MALFORMED_EVENT' as const,
      message: 'Malformed Stellar event',
      cursor: '42',
      contractId: 'C1',
    };

    await pushAlertJob(alert);
    await pushAlertJob(alert);

    expect(QueueMock).toHaveBeenCalledTimes(1);
    expect(QueueMock).toHaveBeenCalledWith('alert_queue', { connection: expect.any(Object) });
    expect(add).toHaveBeenCalledTimes(2);
    expect(add).toHaveBeenCalledWith('alert', alert);

    await disconnectQueueRedis();
    expect(close).toHaveBeenCalledTimes(1);

    await pushAlertJob(alert);
    expect(QueueMock).toHaveBeenCalledTimes(2);
  });
});
