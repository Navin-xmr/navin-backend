import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

type MockCacheClient = {
  get: jest.Mock<(key: string) => Promise<string | null>>;
  set: jest.Mock<(...args: unknown[]) => Promise<unknown>>;
  scan: jest.Mock<(...args: unknown[]) => Promise<[string, string[]]>>;
  del: jest.Mock<(...keys: string[]) => Promise<number>>;
};

function createMockClient(): MockCacheClient {
  return {
    get: jest.fn(async (_key: string) => null),
    set: jest.fn(async () => 'OK'),
    scan: jest.fn(async () => ['0', [] as string[]] as [string, string[]]),
    del: jest.fn(async () => 0),
  };
}

describe('resilient Redis cache recovery', () => {
  let now = 1_000_000;
  let dateNowSpy: ReturnType<typeof jest.spyOn>;

  beforeEach(() => {
    jest.resetModules();
    jest.clearAllMocks();
    now = 1_000_000;
    dateNowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
  });

  afterEach(() => {
    dateNowSpy.mockRestore();
  });

  it('reopens after cooldown and resumes analytics cache reads after a transient failure', async () => {
    const client = createMockClient();
    const getRedisClient = jest.fn(() => client);

    await jest.unstable_mockModule('../src/infra/redis/connection.js', () => ({
      getRedisClient,
      getRedisConnection: jest.fn(() => ({})),
      getBullMQConnection: jest.fn(() => ({})),
    }));

    const { readAnalyticsPerformanceCache, analyticsPerformanceCacheKey } = await import(
      '../src/modules/analytics/analytics.cache.js'
    );
    const key = analyticsPerformanceCacheKey('2026-01-01', '2026-01-31', 'day');
    const payload = { totalShipments: 0 } as never;
    const cachedValue = JSON.stringify(payload);

    // Transient failure opens the circuit.
    getRedisClient.mockImplementationOnce(() => {
      throw new Error('redis down');
    });
    await expect(readAnalyticsPerformanceCache(key)).resolves.toBeNull();
    expect(getRedisClient).toHaveBeenCalledTimes(1);

    // During cooldown, Redis is skipped.
    now += 10_000;
    client.get.mockResolvedValueOnce(cachedValue);
    await expect(readAnalyticsPerformanceCache(key)).resolves.toBeNull();
    expect(getRedisClient).toHaveBeenCalledTimes(1);
    expect(client.get).not.toHaveBeenCalled();

    // After cooldown, Redis is retried and cache reads resume.
    now += 20_000;
    client.get.mockResolvedValueOnce(cachedValue);
    await expect(readAnalyticsPerformanceCache(key)).resolves.toEqual(payload);
    expect(getRedisClient).toHaveBeenCalledTimes(2);
    expect(client.get).toHaveBeenCalledTimes(1);
  });

  it('reopens after cooldown and resumes shipments ETA cache reads after a transient failure', async () => {
    const client = createMockClient();
    const getRedisClient = jest.fn(() => client);

    await jest.unstable_mockModule('../src/infra/redis/connection.js', () => ({
      getRedisClient,
      getRedisConnection: jest.fn(() => ({})),
      getBullMQConnection: jest.fn(() => ({})),
    }));

    const { readShipmentEtaCache } = await import(
      '../src/modules/shipments/shipmentsEta.cache.js'
    );
    const payload = {
      estimatedArrival: '2026-01-01T00:00:00.000Z',
      distanceRemaining: 10,
      averageSpeed: 40,
      confidence: 'HIGH' as const,
    };
    const cachedValue = JSON.stringify(payload);

    // A Redis command failure opens the circuit.
    client.get.mockRejectedValueOnce(new Error('redis timeout'));
    await expect(readShipmentEtaCache('ship-1')).resolves.toBeNull();
    expect(getRedisClient).toHaveBeenCalledTimes(1);

    // During cooldown, Redis is skipped.
    now += 15_000;
    client.get.mockResolvedValueOnce(cachedValue);
    await expect(readShipmentEtaCache('ship-1')).resolves.toBeNull();
    expect(getRedisClient).toHaveBeenCalledTimes(1);
    expect(client.get).toHaveBeenCalledTimes(1);

    // After cooldown, Redis is retried and cache reads resume.
    now += 15_000;
    client.get.mockResolvedValueOnce(cachedValue);
    await expect(readShipmentEtaCache('ship-1')).resolves.toEqual(payload);
    expect(getRedisClient).toHaveBeenCalledTimes(2);
    expect(client.get).toHaveBeenCalledTimes(2);
  });
});
