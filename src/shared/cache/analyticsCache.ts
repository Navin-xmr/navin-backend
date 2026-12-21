import { getRedisClient } from '../../infra/redis/connection.js';

/**
 * Invalidates all analytics performance cache entries.
 * This is a shared utility for modules that affect analytics data.
 */
export async function invalidateAnalyticsPerformanceCache(): Promise<void> {
  const client = getRedisClient() as unknown as {
    scan: (...args: unknown[]) => Promise<[string, string[]]>;
    del: (...keys: string[]) => Promise<number>;
  } | null;

  if (!client) {
    return;
  }

  try {
    let cursor = '0';
    const prefix = 'analytics:performance:';

    do {
      const [nextCursor, keys] = await client.scan(
        cursor,
        'MATCH',
        `${prefix}*`,
        'COUNT',
        '100'
      );

      if (keys.length > 0) {
        await client.del(...keys);
      }

      cursor = nextCursor;
    } while (cursor !== '0');
  } catch {
    // Redis unavailable - silently fail
  }
}

/**
 * Invalidates analytics summary cache for an organization.
 * This is a shared utility for modules that affect analytics data.
 */
export async function invalidateAnalyticsSummaryCache(organizationId?: string): Promise<void> {
  const client = getRedisClient() as unknown as {
    del: (...keys: string[]) => Promise<number>;
  } | null;

  if (!client) {
    return;
  }

  try {
    const key = `analytics:summary:${organizationId || 'global'}`;
    await client.del(key);
  } catch {
    // Redis unavailable - silently fail
  }
}
