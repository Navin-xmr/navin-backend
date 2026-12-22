import { logger } from '../../shared/logger/logger.js';
import { getRedisClient } from './connection.js';

export type RedisCacheClient = {
  get: (key: string) => Promise<string | null>;
  set: (...args: unknown[]) => Promise<unknown>;
  scan: (...args: unknown[]) => Promise<[string, string[]]>;
  del: (...keys: string[]) => Promise<number>;
};

export const DEFAULT_REDIS_CACHE_COOLDOWN_MS = 30_000;

export interface ResilientRedisCacheOptions {
  /** Cache name used in log lines. */
  name: string;
  /** How long to skip Redis after a failure before retrying. */
  cooldownMs?: number;
  /** Client factory; defaults to the shared Redis connection. */
  getClient?: () => RedisCacheClient;
  /** Clock override for tests. */
  now?: () => number;
}

/**
 * Cache client wrapper with a timed circuit breaker.
 *
 * A Redis error opens the circuit for `cooldownMs`. Calls during the cooldown
 * skip Redis and use the caller's fallback value. After the cooldown the next
 * call retries Redis, so caching resumes without a process restart.
 */
export class ResilientRedisCache {
  private readonly name: string;
  private readonly cooldownMs: number;
  private readonly getClientImpl: () => RedisCacheClient;
  private readonly now: () => number;
  private open = false;
  private openUntil = 0;

  constructor(options: ResilientRedisCacheOptions) {
    this.name = options.name;
    this.cooldownMs = options.cooldownMs ?? DEFAULT_REDIS_CACHE_COOLDOWN_MS;
    this.getClientImpl =
      options.getClient ?? (() => getRedisClient() as unknown as RedisCacheClient);
    this.now = options.now ?? (() => Date.now());
  }

  private getClient(): RedisCacheClient | null {
    const current = this.now();
    if (this.open) {
      if (current < this.openUntil) {
        return null;
      }
      this.open = false;
      logger.info({ cache: this.name }, 'Redis cache cooldown elapsed; retrying Redis connection');
    }

    try {
      return this.getClientImpl();
    } catch (error) {
      this.recordFailure(error);
      return null;
    }
  }

  recordFailure(error?: unknown): void {
    this.openUntil = this.now() + this.cooldownMs;
    if (this.open) {
      return;
    }
    this.open = true;
    logger.warn(
      { cache: this.name, cooldownMs: this.cooldownMs, err: error },
      'Redis cache unavailable; opening circuit until cooldown elapses'
    );
  }

  /**
   * Run a cache operation with a fallback. Returns `fallback` when the circuit
   * is open or when Redis throws, and opens the circuit on failure.
   */
  async run<T>(fallback: T, operation: (client: RedisCacheClient) => Promise<T>): Promise<T> {
    const client = this.getClient();
    if (!client) {
      return fallback;
    }

    try {
      return await operation(client);
    } catch (error) {
      this.recordFailure(error);
      return fallback;
    }
  }
}
