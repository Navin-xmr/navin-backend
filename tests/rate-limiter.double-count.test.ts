import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import request from 'supertest';
import { createChainFactoryMock, createSocketIoMock } from './helpers/mocks.js';

const ROUTES: Array<['get' | 'post', string, string]> = [
  ['post', '/api/auth/login', '5'],
  ['post', '/api/auth/signup', '10'],
  ['post', '/api/auth/forgot-password', '5'],
  ['post', '/api/auth/reset-password', '5'],
  ['post', '/api/auth/2fa/verify', '5'],
  ['post', '/api/auth/2fa/backup-codes/regenerate', '10'],
  ['get', '/api/public/tracking/UNKNOWN-1', '10'],
  ['post', '/api/notifications/phone/send-otp', '5'],
  ['post', '/api/notifications/phone/verify-otp', '5'],
  ['get', '/api/users', '100'],
];

describe('rate limiter scoping', () => {
  // express-rate-limit only validates a limiter's first request, so every case
  // needs freshly loaded limiters.
  beforeEach(() => {
    jest.resetModules();
    jest.unstable_mockModule('../src/services/chain/factory.js', () => createChainFactoryMock());
    jest.unstable_mockModule('../src/infra/socket/io.js', () => createSocketIoMock());
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each(ROUTES)('%s %s is counted once, with limit %s', async (method, path, limit) => {
    const spies = [
      jest.spyOn(console, 'error').mockImplementation(() => undefined),
      jest.spyOn(console, 'warn').mockImplementation(() => undefined),
    ];
    const { buildApp } = await import('../src/app.js');

    const res = await request(buildApp())[method](path);

    const codes = spies
      .flatMap(spy => spy.mock.calls.flat())
      .map(arg => (arg as { code?: string } | undefined)?.code);
    expect(codes).not.toContain('ERR_ERL_DOUBLE_COUNT');
    expect(res.headers['ratelimit-limit']).toBe(limit);
  });
});
