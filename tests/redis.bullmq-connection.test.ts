import { describe, expect, it } from '@jest/globals';
import { parseRedisUrl } from '../src/infra/redis/connection.js';

describe('parseRedisUrl', () => {
  it('keeps username, password, port and db', () => {
    expect(parseRedisUrl('redis://user:pass@host:6380/2')).toEqual({
      host: 'host',
      port: 6380,
      username: 'user',
      password: 'pass',
      db: 2,
    });
  });

  it('enables TLS for rediss:// and supports password-only auth', () => {
    expect(parseRedisUrl('rediss://:secret@host:6379')).toEqual({
      host: 'host',
      port: 6379,
      password: 'secret',
      tls: {},
    });
  });

  it('decodes percent-encoded credentials', () => {
    expect(parseRedisUrl('redis://user:p%40ss%2Fword@host')).toMatchObject({
      port: 6379,
      password: 'p@ss/word',
    });
  });

  it('adds no auth, db or TLS for a plain URL', () => {
    expect(parseRedisUrl('redis://127.0.0.1:6379')).toEqual({ host: '127.0.0.1', port: 6379 });
  });
});
