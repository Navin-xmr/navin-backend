import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import mongoose, { Types } from 'mongoose';
import { PaymentModel, PaymentStatus } from '../src/modules/payments/payments.model.js';
import {
  createPayment,
  decodePaymentCursor,
  getPaymentsByOrganization,
} from '../src/modules/payments/payments.repo.js';

async function collectAllPages(
  organizationId: string,
  sortBy: 'amount' | 'status' | 'createdAt',
  sortOrder: 'asc' | 'desc',
  limit: number
) {
  const seenIds: string[] = [];
  const rows: Array<{ id: string; amount: number; status: PaymentStatus }> = [];
  let cursor: string | undefined;
  let pages = 0;

  while (pages < 20) {
    pages += 1;
    const page = await getPaymentsByOrganization(organizationId, {
      sortBy,
      sortOrder,
      limit,
      cursor,
    });
    for (const item of page.data) {
      const id = item._id.toString();
      seenIds.push(id);
      rows.push({ id, amount: item.amount, status: item.status });
    }
    if (!page.hasMore || !page.nextCursor) {
      break;
    }
    cursor = page.nextCursor;
  }

  return { seenIds, rows, pages };
}

describe('getPaymentsByOrganization compound cursor pagination (#1163)', () => {
  const orgId = new Types.ObjectId().toString();

  beforeAll(async () => {
    const uri = process.env.MONGO_URI ?? process.env.MONGODB_URI;
    if (uri && mongoose.connection.readyState === 0) {
      await mongoose.connect(uri);
    }
  });

  beforeEach(async () => {
    await PaymentModel.deleteMany({ organizationId: new Types.ObjectId(orgId) });
    // Seed 7 payments with deliberate ties in both amount and status,
    // inserted out of amount/status order so _id order diverges from sort order.
    const specs: Array<{ amount: number; status: PaymentStatus }> = [
      { amount: 200, status: PaymentStatus.RELEASED },
      { amount: 100, status: PaymentStatus.PENDING },
      { amount: 200, status: PaymentStatus.PENDING },
      { amount: 500, status: PaymentStatus.ESCROWED },
      { amount: 100, status: PaymentStatus.RELEASED },
      { amount: 200, status: PaymentStatus.ESCROWED },
      { amount: 50, status: PaymentStatus.PENDING },
    ];
    for (const spec of specs) {
      await createPayment({
        shipmentId: new Types.ObjectId(),
        organizationId: orgId,
        amount: spec.amount,
        token: 'USDC',
        status: spec.status,
      });
    }
  });

  afterAll(async () => {
    await PaymentModel.deleteMany({ organizationId: new Types.ObjectId(orgId) });
    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
    }
  });

  it.each(['desc', 'asc'] as const)(
    'paginates by amount (%s) across ties with zero skipped or duplicate records',
    async sortOrder => {
      const { seenIds, rows, pages } = await collectAllPages(orgId, 'amount', sortOrder, 2);

      expect(pages).toBe(4);
      expect(seenIds).toHaveLength(7);
      expect(new Set(seenIds).size).toBe(7);

      const expectedAmounts =
        sortOrder === 'desc'
          ? [500, 200, 200, 200, 100, 100, 50]
          : [50, 100, 100, 200, 200, 200, 500];
      expect(rows.map(r => r.amount)).toEqual(expectedAmounts);

      // Verify deterministic _id tie-breaking within equal amounts
      for (let i = 1; i < rows.length; i += 1) {
        if (rows[i].amount === rows[i - 1].amount) {
          if (sortOrder === 'desc') {
            expect(rows[i].id < rows[i - 1].id).toBe(true);
          } else {
            expect(rows[i].id > rows[i - 1].id).toBe(true);
          }
        }
      }
    }
  );

  it.each(['desc', 'asc'] as const)(
    'paginates by status (%s) across ties with zero skipped or duplicate records',
    async sortOrder => {
      const { seenIds, rows, pages } = await collectAllPages(orgId, 'status', sortOrder, 2);

      expect(pages).toBe(4);
      expect(seenIds).toHaveLength(7);
      expect(new Set(seenIds).size).toBe(7);

      for (let i = 1; i < rows.length; i += 1) {
        const prev = rows[i - 1];
        const curr = rows[i];
        if (sortOrder === 'desc') {
          expect(curr.status <= prev.status).toBe(true);
          if (curr.status === prev.status) {
            expect(curr.id < prev.id).toBe(true);
          }
        } else {
          expect(curr.status >= prev.status).toBe(true);
          if (curr.status === prev.status) {
            expect(curr.id > prev.id).toBe(true);
          }
        }
      }
    }
  );

  it('emits compound cursors for amount/status and preserves raw ObjectId cursor for createdAt', async () => {
    const amountPage = await getPaymentsByOrganization(orgId, {
      sortBy: 'amount',
      sortOrder: 'desc',
      limit: 2,
    });
    expect(amountPage.nextCursor).toBeTruthy();
    expect(decodePaymentCursor(amountPage.nextCursor!)).toMatchObject({ f: 'amount' });

    const createdPage = await getPaymentsByOrganization(orgId, {
      sortBy: 'createdAt',
      sortOrder: 'desc',
      limit: 2,
    });
    expect(createdPage.nextCursor).toBeTruthy();
    expect(Types.ObjectId.isValid(createdPage.nextCursor!)).toBe(true);
  });
});
