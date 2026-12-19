import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { Types } from 'mongoose';
import { SESSION_TTL_MS, SessionModel } from '../src/modules/auth/session.model.js';
import { createSession, listSessions, touchSession } from '../src/modules/auth/session.service.js';

describe('SessionModel TTL index and session expiry lifecycle (#1161)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('registers a MongoDB TTL index on expiresAt with expireAfterSeconds: 0', () => {
    const indexes = SessionModel.schema.indexes();
    const ttlIndex = indexes.find(
      ([keys]) => 'expiresAt' in keys && (keys as Record<string, unknown>).expiresAt === 1
    );

    expect(ttlIndex).toBeDefined();
    expect(ttlIndex?.[1]).toMatchObject({ expireAfterSeconds: 0 });
  });

  it('populates expiresAt and lastUsedAt when creating a session', async () => {
    const createSpy = jest.spyOn(SessionModel, 'create').mockResolvedValue({} as never);
    const before = Date.now();

    await createSession({
      userId: new Types.ObjectId().toString(),
      jti: 'jti-create-test',
      ip: '127.0.0.1',
      userAgent: 'jest-agent',
    });

    const after = Date.now();
    expect(createSpy).toHaveBeenCalledTimes(1);
    const payload = createSpy.mock.calls[0]?.[0] as {
      lastUsedAt: Date;
      expiresAt: Date;
      jti: string;
    };
    expect(payload.jti).toBe('jti-create-test');
    expect(payload.lastUsedAt).toBeInstanceOf(Date);
    expect(payload.expiresAt).toBeInstanceOf(Date);
    expect(payload.expiresAt.getTime() - payload.lastUsedAt.getTime()).toBe(SESSION_TTL_MS);
    expect(payload.lastUsedAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(payload.lastUsedAt.getTime()).toBeLessThanOrEqual(after);
  });

  it('slides expiresAt forward when touching/refreshing an active session', async () => {
    const updateOneSpy = jest.spyOn(SessionModel, 'updateOne').mockResolvedValue({} as never);
    const now = new Date('2026-12-19T18:00:00.000Z');

    await touchSession('jti-refresh-test', now);

    expect(updateOneSpy).toHaveBeenCalledWith(
      { jti: 'jti-refresh-test' },
      {
        $set: {
          lastUsedAt: now,
          expiresAt: new Date(now.getTime() + SESSION_TTL_MS),
        },
      }
    );
  });

  it('excludes expired sessions in listSessions while keeping legacy documents readable', async () => {
    const lean = jest.fn<() => Promise<unknown[]>>().mockResolvedValue([]);
    const select = jest.fn(() => ({ lean }));
    const sort = jest.fn(() => ({ select }));
    const findSpy = jest
      .spyOn(SessionModel, 'find')
      .mockReturnValue({ sort } as unknown as ReturnType<typeof SessionModel.find>);

    const userId = new Types.ObjectId().toString();
    await listSessions(userId);

    expect(findSpy).toHaveBeenCalledTimes(1);
    const filter = findSpy.mock.calls[0]?.[0] as {
      userId: string;
      $or: Array<{ expiresAt: { $gt?: Date; $exists?: boolean } }>;
    };
    expect(filter.userId).toBe(userId);
    expect(filter.$or).toHaveLength(2);
    expect(filter.$or[0]?.expiresAt.$gt).toBeInstanceOf(Date);
    expect(filter.$or[1]?.expiresAt.$exists).toBe(false);
  });
});
