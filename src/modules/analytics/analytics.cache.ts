import { ResilientRedisCache } from '../../infra/redis/resilientCache.js';
import type { AnalyticsDashboardPayload } from './analytics.service.js';

export interface AnalyticsSummary {
  onTimeDeliveryRate: number;
  onTimeDeliveryRatePrev: number;
  onTimeDeliverySparkline: number[];
  averageTransitDays: number;
  averageTransitDaysPrev: number;
  averageTransitSparkline: number[];
  totalShipmentsThisMonth: number;
  totalShipmentsPrevMonth: number;
  shipmentsSparkline: number[];
  disputeRate: number;
  disputeRatePrev: number;
  disputesSparkline: number[];
  lastUpdated: string;
}

const ANALYTICS_CACHE_PREFIX = 'analytics:performance:';
const ANALYTICS_SUMMARY_CACHE_PREFIX = 'analytics:summary:';
const ANALYTICS_CACHE_TTL_SECONDS = 300;
const ANALYTICS_SUMMARY_TTL_SECONDS = 300;
const ANALYTICS_CACHE_COOLDOWN_MS = 30_000;

const analyticsCache = new ResilientRedisCache({
  name: 'analytics',
  cooldownMs: ANALYTICS_CACHE_COOLDOWN_MS,
});

export function analyticsPerformanceCacheKey(
  startDateIso: string,
  endDateIso: string,
  granularity: string
): string {
  return `${ANALYTICS_CACHE_PREFIX}${startDateIso}:${endDateIso}:${granularity}`;
}

export function analyticsSummaryCacheKey(organizationId?: string): string {
  return `${ANALYTICS_SUMMARY_CACHE_PREFIX}${organizationId || 'global'}`;
}

export async function readAnalyticsPerformanceCache(
  key: string
): Promise<AnalyticsDashboardPayload | null> {
  return analyticsCache.run<AnalyticsDashboardPayload | null>(null, async client => {
    const value = await client.get(key);
    if (!value) {
      return null;
    }
    return JSON.parse(value) as AnalyticsDashboardPayload;
  });
}

export async function readAnalyticsSummaryCache(key: string): Promise<AnalyticsSummary | null> {
  return analyticsCache.run<AnalyticsSummary | null>(null, async client => {
    const value = await client.get(key);
    if (!value) {
      return null;
    }
    return JSON.parse(value) as AnalyticsSummary;
  });
}

export async function writeAnalyticsPerformanceCache(
  key: string,
  payload: AnalyticsDashboardPayload
): Promise<void> {
  await analyticsCache.run<void>(undefined, async client => {
    await client.set(key, JSON.stringify(payload), 'EX', ANALYTICS_CACHE_TTL_SECONDS);
  });
}

export async function writeAnalyticsSummaryCache(
  key: string,
  payload: AnalyticsSummary
): Promise<void> {
  await analyticsCache.run<void>(undefined, async client => {
    await client.set(key, JSON.stringify(payload), 'EX', ANALYTICS_SUMMARY_TTL_SECONDS);
  });
}

export async function invalidateAnalyticsPerformanceCache(): Promise<void> {
  await analyticsCache.run<void>(undefined, async client => {
    let cursor = '0';

    do {
      const [nextCursor, keys] = await client.scan(
        cursor,
        'MATCH',
        `${ANALYTICS_CACHE_PREFIX}*`,
        'COUNT',
        '100'
      );

      if (keys.length > 0) {
        await client.del(...keys);
      }

      cursor = nextCursor;
    } while (cursor !== '0');
  });
}

export async function invalidateAnalyticsSummaryCache(organizationId?: string): Promise<void> {
  await analyticsCache.run<void>(undefined, async client => {
    const key = analyticsSummaryCacheKey(organizationId);
    await client.del(key);
  });
}
