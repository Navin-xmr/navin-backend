import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { Types } from 'mongoose';
import { escapeRegex } from '../src/shared/utils/regex.js';
import { UserModel } from '../src/modules/users/users.model.js';
import { findUsersByOrganizationId } from '../src/modules/users/users.repo.js';
import { ListUsersQuerySchema } from '../src/modules/users/users.validation.js';
import { NotificationModel } from '../src/modules/notifications/notifications.model.js';
import { getNotificationsService } from '../src/modules/notifications/notifications.service.js';
import { GetNotificationsQuerySchema } from '../src/modules/notifications/notifications.validation.js';

describe('search regex escaping (#1164)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('escapes all RegExp metacharacters so they match literally without throwing', () => {
    const special = '.*+?^${}()|[]\\';
    const escaped = escapeRegex(special);
    const regex = new RegExp(escaped, 'i');

    expect(regex.test(special)).toBe(true);
    expect(regex.test('unrelated text')).toBe(false);
  });

  it('escapes potential ReDoS patterns in findUsersByOrganizationId without backtracking', async () => {
    const lean = jest.fn<() => Promise<unknown[]>>().mockResolvedValue([]);
    const limit = jest.fn(() => ({ lean }));
    const sort = jest.fn(() => ({ limit }));
    const select = jest.fn(() => ({ sort }));
    const findSpy = jest
      .spyOn(UserModel, 'find')
      .mockReturnValue({ select } as unknown as ReturnType<typeof UserModel.find>);
    jest.spyOn(UserModel, 'countDocuments').mockResolvedValue(0 as never);

    const orgId = new Types.ObjectId().toString();
    const evil = '(a+)+$ .*[unclosed';

    await findUsersByOrganizationId(orgId, { search: evil });

    expect(findSpy).toHaveBeenCalledTimes(1);
    const filter = findSpy.mock.calls[0]?.[0] as { $or: Array<{ name?: RegExp; email?: RegExp }> };
    const nameRegex = filter.$or[0]?.name;
    expect(nameRegex).toBeInstanceOf(RegExp);
    expect(nameRegex?.source).toBe(escapeRegex(evil));
    expect(nameRegex?.test(evil)).toBe(true);
    expect(nameRegex?.test('aaaaaaaaaaaaaaaaaaaaaaaaaaaa!')).toBe(false);
  });

  it('escapes regex metacharacters in getNotificationsService query filter', async () => {
    const lean = jest.fn<() => Promise<unknown[]>>().mockResolvedValue([]);
    const limit = jest.fn(() => ({ lean }));
    const skip = jest.fn(() => ({ limit }));
    const sort = jest.fn(() => ({ skip }));
    const findSpy = jest
      .spyOn(NotificationModel, 'find')
      .mockReturnValue({ sort } as unknown as ReturnType<typeof NotificationModel.find>);
    jest.spyOn(NotificationModel, 'countDocuments').mockResolvedValue(0 as never);

    const userId = new Types.ObjectId().toString();
    const special = 'invoice [USD] $100+ (paid)?';

    await getNotificationsService(userId, { page: 1, limit: 20, q: special });

    expect(findSpy).toHaveBeenCalledTimes(1);
    const filter = findSpy.mock.calls[0]?.[0] as {
      $or: Array<{
        title?: { $regex: string; $options: string };
        description?: { $regex: string; $options: string };
      }>;
    };
    const expected = escapeRegex(special);
    expect(filter.$or).toEqual([
      { title: { $regex: expected, $options: 'i' } },
      { description: { $regex: expected, $options: 'i' } },
    ]);
    expect(new RegExp(expected, 'i').test(special)).toBe(true);
    expect(new RegExp(expected, 'i').test('invoice USD 100 paid')).toBe(false);
  });

  it('enforces search string max length in Zod schemas', () => {
    const okSearch = 'a'.repeat(100);
    const tooLong = 'a'.repeat(101);

    expect(ListUsersQuerySchema.safeParse({ search: okSearch }).success).toBe(true);
    expect(ListUsersQuerySchema.safeParse({ search: tooLong }).success).toBe(false);

    expect(GetNotificationsQuerySchema.safeParse({ q: okSearch }).success).toBe(true);
    expect(GetNotificationsQuerySchema.safeParse({ q: tooLong }).success).toBe(false);
  });
});
