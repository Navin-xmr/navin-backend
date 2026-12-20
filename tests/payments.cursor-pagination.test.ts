/**
 * Tests for getPaymentsByOrganization compound cursor pagination.
 *
 * Uses MongoMemoryServer so we can seed real documents and verify that
 * multi-page traversal with sortBy='amount' and sortBy='status' produces
 * exactly the full set — zero skipped or duplicate records.
 *
 * Also verifies that the createdAt/plain-_id cursor path still works.
 */
import { beforeAll, afterAll, beforeEach, afterEach, describe, it, expect } from '@jest/globals';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose, { Types } from 'mongoose';
import { PaymentModel, PaymentStatus } from '../src/modules/payments/payments.model.js';
import { getPaymentsByOrganization } from '../src/modules/payments/payments.repo.js';

// ── Mongo wiring ──────────────────────────────────────────────────────────────

let mongoServer: MongoMemoryServer;

beforeAll(async () => {
  if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
}, 120_000);

afterAll(async () => {
  if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
  await mongoServer?.stop();
});

afterEach(async () => {
  await PaymentModel.deleteMany({});
});

// ── Helpers ───────────────────────────────────────────────────────────────────

const ORG_ID = new Types.ObjectId().toHexString();
const SHIP_ID = new Types.ObjectId().toHexString();

async function seedPayments(
  specs: Array<{ amount: number; status: PaymentStatus }>
) {
  return PaymentModel.insertMany(
    specs.map(s => ({
      shipmentId: new Types.ObjectId(SHIP_ID),
      organizationId: new Types.ObjectId(ORG_ID),
      amount: s.amount,
      token: 'USDC',
      tokenType: 'USDC',
      status: s.status,
    }))
  );
}

/** Walk all pages and collect IDs; throws if any page returns an error. */
async function collectAllIds(
  sortBy: string,
  sortOrder: 'asc' | 'desc',
  pageSize: number
): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | undefined;

  for (;;) {
    const page = await getPaymentsByOrganization(ORG_ID, {
      sortBy,
      sortOrder,
      limit: pageSize,
      cursor,
    });

    for (const doc of page.data) ids.push(doc._id.toString());

    if (!page.hasMore || !page.nextCursor) break;
    cursor = page.nextCursor;
  }

  return ids;
}

// ── sortBy='createdAt' (baseline — plain _id cursor) ─────────────────────────

describe('getPaymentsByOrganization — sortBy=createdAt cursor pagination', () => {
  it('returns all records across pages with zero duplicates or skips', async () => {
    await seedPayments(
      Array.from({ length: 7 }, (_, i) => ({
        amount: 100 + i,
        status: PaymentStatus.PENDING,
      }))
    );

    const ids = await collectAllIds('createdAt', 'desc', 3);

    expect(ids).toHaveLength(7);
    expect(new Set(ids).size).toBe(7); // no duplicates
  });
});

// ── sortBy='amount' cursor pagination ────────────────────────────────────────

describe('getPaymentsByOrganization — sortBy=amount cursor pagination', () => {
  it('returns all records across pages descending with zero duplicates or skips', async () => {
    await seedPayments([
      { amount: 500, status: PaymentStatus.PENDING },
      { amount: 300, status: PaymentStatus.PENDING },
      { amount: 300, status: PaymentStatus.PENDING }, // tie
      { amount: 100, status: PaymentStatus.PENDING },
      { amount: 200, status: PaymentStatus.PENDING },
      { amount: 400, status: PaymentStatus.PENDING },
    ]);

    const ids = await collectAllIds('amount', 'desc', 2);

    expect(ids).toHaveLength(6);
    expect(new Set(ids).size).toBe(6);
  });

  it('returns all records across pages ascending with zero duplicates or skips', async () => {
    await seedPayments([
      { amount: 50, status: PaymentStatus.PENDING },
      { amount: 150, status: PaymentStatus.PENDING },
      { amount: 50, status: PaymentStatus.PENDING }, // tie
      { amount: 200, status: PaymentStatus.PENDING },
      { amount: 75, status: PaymentStatus.PENDING },
    ]);

    const ids = await collectAllIds('amount', 'asc', 2);

    expect(ids).toHaveLength(5);
    expect(new Set(ids).size).toBe(5);
  });

  it('handles all records having the same amount (all ties) without duplicates', async () => {
    await seedPayments(
      Array.from({ length: 8 }, () => ({
        amount: 999,
        status: PaymentStatus.PENDING,
      }))
    );

    const ids = await collectAllIds('amount', 'desc', 3);

    expect(ids).toHaveLength(8);
    expect(new Set(ids).size).toBe(8);
  });

  it('page boundaries land exactly on tie values without skipping neighbours', async () => {
    // Three records with amount=100; page size 2 must split cleanly
    await seedPayments([
      { amount: 200, status: PaymentStatus.PENDING },
      { amount: 100, status: PaymentStatus.PENDING },
      { amount: 100, status: PaymentStatus.PENDING },
      { amount: 100, status: PaymentStatus.PENDING },
      { amount: 50, status: PaymentStatus.PENDING },
    ]);

    const ids = await collectAllIds('amount', 'desc', 2);

    expect(ids).toHaveLength(5);
    expect(new Set(ids).size).toBe(5);
  });

  it('returns records in strictly descending amount order (ties broken by _id)', async () => {
    await seedPayments([
      { amount: 300, status: PaymentStatus.PENDING },
      { amount: 100, status: PaymentStatus.PENDING },
      { amount: 200, status: PaymentStatus.PENDING },
    ]);

    const ids = await collectAllIds('amount', 'desc', 10);
    const docs = await PaymentModel.find({
      _id: { $in: ids.map(id => new Types.ObjectId(id)) },
    }).lean();
    const byId = new Map(docs.map(d => [d._id.toString(), d.amount]));
    const amounts = ids.map(id => byId.get(id) ?? 0);

    for (let i = 0; i < amounts.length - 1; i++) {
      expect(amounts[i]).toBeGreaterThanOrEqual(amounts[i + 1]);
    }
  });
});

// ── sortBy='status' cursor pagination ────────────────────────────────────────

describe('getPaymentsByOrganization — sortBy=status cursor pagination', () => {
  it('returns all records across pages descending with zero duplicates or skips', async () => {
    const statuses: PaymentStatus[] = [
      PaymentStatus.RELEASED,
      PaymentStatus.PENDING,
      PaymentStatus.ESCROWED,
      PaymentStatus.PENDING, // tie
      PaymentStatus.FAILED,
      PaymentStatus.DISPUTED,
      PaymentStatus.RELEASED, // tie
    ];
    await seedPayments(statuses.map(status => ({ amount: 100, status })));

    const ids = await collectAllIds('status', 'desc', 3);

    expect(ids).toHaveLength(7);
    expect(new Set(ids).size).toBe(7);
  });

  it('returns all records across pages ascending with zero duplicates or skips', async () => {
    const statuses: PaymentStatus[] = [
      PaymentStatus.PENDING,
      PaymentStatus.ESCROWED,
      PaymentStatus.RELEASED,
      PaymentStatus.PENDING,
      PaymentStatus.RELEASED,
    ];
    await seedPayments(statuses.map(status => ({ amount: 50, status })));

    const ids = await collectAllIds('status', 'asc', 2);

    expect(ids).toHaveLength(5);
    expect(new Set(ids).size).toBe(5);
  });

  it('handles all records having the same status (all ties) without duplicates', async () => {
    await seedPayments(
      Array.from({ length: 6 }, () => ({
        amount: 100,
        status: PaymentStatus.ESCROWED,
      }))
    );

    const ids = await collectAllIds('status', 'desc', 2);

    expect(ids).toHaveLength(6);
    expect(new Set(ids).size).toBe(6);
  });
});

// ── Cursor token integrity ────────────────────────────────────────────────────

describe('getPaymentsByOrganization — cursor token format', () => {
  it('nextCursor for sortBy=amount is a valid base64url JSON token', async () => {
    await seedPayments([
      { amount: 100, status: PaymentStatus.PENDING },
      { amount: 200, status: PaymentStatus.PENDING },
      { amount: 300, status: PaymentStatus.PENDING },
    ]);

    const page1 = await getPaymentsByOrganization(ORG_ID, {
      sortBy: 'amount',
      sortOrder: 'desc',
      limit: 1,
    });

    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).not.toBeNull();

    // Must be decodable
    const decoded = JSON.parse(
      Buffer.from(page1.nextCursor!, 'base64url').toString('utf8')
    ) as { v: unknown; id: string };
    expect(decoded).toHaveProperty('v');
    expect(decoded).toHaveProperty('id');
  });

  it('nextCursor for sortBy=createdAt is a plain ObjectId string', async () => {
    await seedPayments([
      { amount: 100, status: PaymentStatus.PENDING },
      { amount: 200, status: PaymentStatus.PENDING },
    ]);

    const page1 = await getPaymentsByOrganization(ORG_ID, {
      sortBy: 'createdAt',
      sortOrder: 'desc',
      limit: 1,
    });

    expect(page1.hasMore).toBe(true);
    // Should be a valid ObjectId hex string (24 chars)
    expect(page1.nextCursor).toMatch(/^[0-9a-f]{24}$/);
  });

  it('throws on a corrupted cursor token for sortBy=amount', async () => {
    await seedPayments([{ amount: 100, status: PaymentStatus.PENDING }]);

    await expect(
      getPaymentsByOrganization(ORG_ID, {
        sortBy: 'amount',
        sortOrder: 'desc',
        limit: 10,
        cursor: 'not-valid-base64url-json',
      })
    ).rejects.toThrow();
  });
});

// ── hasMore and total ─────────────────────────────────────────────────────────

describe('getPaymentsByOrganization — hasMore / total', () => {
  it('hasMore is false when fewer records than limit exist', async () => {
    await seedPayments([
      { amount: 100, status: PaymentStatus.PENDING },
      { amount: 200, status: PaymentStatus.PENDING },
    ]);

    const result = await getPaymentsByOrganization(ORG_ID, {
      sortBy: 'amount',
      limit: 10,
    });

    expect(result.hasMore).toBe(false);
    expect(result.nextCursor).toBeNull();
  });

  it('total reflects the full collection count, not just the page', async () => {
    await seedPayments(
      Array.from({ length: 5 }, (_, i) => ({
        amount: 100 + i * 10,
        status: PaymentStatus.PENDING,
      }))
    );

    const result = await getPaymentsByOrganization(ORG_ID, {
      sortBy: 'amount',
      limit: 2,
    });

    expect(result.total).toBe(5);
    expect(result.data).toHaveLength(2);
    expect(result.hasMore).toBe(true);
  });
});
