import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createUsersModelMock } from './helpers/mocks.js';

const PHONE = '+15551234567';
const TWILIO = { TWILIO_SID: 'AC123', TWILIO_TOKEN: 'token', TWILIO_FROM: '+15550000000' };

const setex = jest.fn<(key: string, ttl: number, value: string) => Promise<string>>();
const createMessage = jest.fn<(message: { body: string }) => Promise<unknown>>();
const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };

async function loadService(env: Record<string, unknown>) {
  jest.resetModules();
  jest.unstable_mockModule('../src/env.js', () => ({ env }));
  jest.unstable_mockModule('../src/shared/logger/logger.js', () => ({ logger }));
  jest.unstable_mockModule('../src/modules/users/users.model.js', () => createUsersModelMock());
  jest.unstable_mockModule('../src/infra/redis/connection.js', () => ({
    getRedisClient: () => ({ ttl: async () => -2, setex }),
  }));
  jest.unstable_mockModule('twilio', () => ({
    default: () => ({ messages: { create: createMessage } }),
  }));
  return import('../src/modules/notifications/sms-otp.service.js');
}

function loggedText(): string {
  return JSON.stringify(Object.values(logger).flatMap(fn => fn.mock.calls));
}

describe('sendOtpService logging', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    setex.mockResolvedValue('OK');
  });

  it('never logs the OTP or full phone outside production', async () => {
    const { sendOtpService } = await loadService({ NODE_ENV: 'development' });

    await sendOtpService('user-1', PHONE);

    const storedHash = setex.mock.calls[0][2];
    const sixDigitRuns = loggedText().match(/\d{6}/g) ?? [];
    const hashes = sixDigitRuns.map(code => createHash('sha256').update(code).digest('hex'));
    expect(logger.info).toHaveBeenCalled();
    expect(hashes).not.toContain(storedHash);
    expect(loggedText()).not.toContain(PHONE);
  });

  it('never logs the OTP when Twilio fails with an error carrying the body', async () => {
    createMessage.mockImplementation(async message => {
      throw Object.assign(new Error(message.body), { code: 21211, status: 400 });
    });
    const { sendOtpService } = await loadService({ NODE_ENV: 'production', ...TWILIO });

    await expect(sendOtpService('user-1', PHONE)).rejects.toMatchObject({ statusCode: 503 });

    const otp = createMessage.mock.calls[0][0].body.match(/\d{6}/)?.[0];
    expect(otp).toBeDefined();
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ code: 21211, status: 400 }),
      expect.any(String)
    );
    expect(loggedText()).not.toContain(otp);
    expect(loggedText()).not.toContain(PHONE);
  });

  it('rejects in production when Twilio is not configured', async () => {
    const { sendOtpService } = await loadService({ NODE_ENV: 'production' });

    await expect(sendOtpService('user-1', PHONE)).rejects.toMatchObject({
      statusCode: 503,
      code: 'ERR_NOTIFICATIONS_SMS_NOT_CONFIGURED',
    });
    expect(setex).not.toHaveBeenCalled();
  });
});
