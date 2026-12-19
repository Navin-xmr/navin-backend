import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { Account, Keypair, Networks, StrKey } from '@stellar/stellar-sdk';
import type { Transaction } from '@stellar/stellar-sdk';

import { SimulatedAdapter } from '../src/services/chain/simulated.adapter.js';
import { buildIdempotencyKey } from '../src/services/chain/idempotency.js';
import { AppError, ErrorCodes } from '../src/shared/http/errors.js';
import { ChainEventSchema } from '../src/shared/types/chain.js';
import type { ChainEvent } from '../src/shared/types/chain.js';
import { generateDataHash } from '../src/shared/utils/crypto.js';
import type { HorizonTransactionRecordMock, SimulatedHorizonClientMock } from './helpers/mocks.js';

const signer = Keypair.random();
const PASSPHRASE = Networks.TESTNET;
const SHIPMENT_ID = '65f1a2b3c4d5e6f708192a3b';
const HASH_A = generateDataHash({ reading: 'a' });
const HASH_B = generateDataHash({ reading: 'b' });

/** In-memory Horizon: records every submitted tx so streamEvents can replay it. */
function createFakeHorizon() {
  const submitted: Transaction[] = [];
  const records: HorizonTransactionRecordMock[] = [];
  let ledger = 1000;

  const client = {
    loadAccount: jest.fn(async (pk: string) => new Account(pk, '100')),
    submitTransaction: jest.fn(async (tx: Transaction) => {
      submitted.push(tx);
      ledger += 1;
      records.push({
        paging_token: String(ledger * 4096),
        hash: tx.hash().toString('hex'),
        ledger_attr: ledger,
        created_at: new Date(Date.UTC(2026, 8, 27, 10, 0, ledger - 1000)).toISOString(),
        envelope_xdr: tx.toEnvelope().toXDR('base64'),
        successful: true,
      });
      return { hash: tx.hash().toString('hex'), ledger };
    }),
    listTransactions: jest.fn(async (_pk: string, cursor: string | undefined, limit: number) => {
      const start = cursor ? records.findIndex(r => r.paging_token === cursor) + 1 : 0;
      return records.slice(start, start + limit);
    }),
  } satisfies SimulatedHorizonClientMock;

  return { client, submitted, records };
}

const collect = async (it: AsyncIterable<ChainEvent>) => {
  const out: ChainEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
};

const manageDataOps = (tx: Transaction) =>
  tx.operations.map(op => {
    if (op.type !== 'manageData') throw new Error(`unexpected op ${op.type}`);
    return { name: op.name, value: op.value?.toString('utf8') };
  });

describe('SimulatedAdapter', () => {
  let horizon: ReturnType<typeof createFakeHorizon>;
  let adapter: SimulatedAdapter;

  beforeEach(() => {
    horizon = createFakeHorizon();
    adapter = new SimulatedAdapter({
      horizon: horizon.client,
      secretKey: signer.secret(),
      networkPassphrase: PASSPHRASE,
    });
  });

  describe('anchorEvent (legacy anchorTelemetryHash flow)', () => {
    it('submits the same manage-data + hash memo and flags the result simulated', async () => {
      const result = await adapter.anchorEvent({
        shipment_id: SHIPMENT_ID,
        data_hash: HASH_A,
        actor: signer.publicKey(),
      });

      const [tx] = horizon.submitted;
      expect(manageDataOps(tx!)).toEqual([{ name: `telemetry:${SHIPMENT_ID}`, value: HASH_A }]);
      expect(tx!.memo.type).toBe('hash');
      expect((tx!.memo.value as Buffer).toString('hex')).toBe(HASH_A);
      expect(tx!.source).toBe(signer.publicKey());
      expect(tx!.signatures).toHaveLength(1);
      expect(tx!.timeBounds?.maxTime).not.toBe('0');
      expect(result).toEqual({ txHash: tx!.hash().toString('hex'), ledger: 1001, simulated: true });
    });

    it('rejects a malformed data_hash with ERR_CHAIN_INVALID_HASH before touching Horizon', async () => {
      await expect(
        adapter.anchorEvent({
          shipment_id: SHIPMENT_ID,
          data_hash: 'nothex',
          actor: signer.publicKey(),
        })
      ).rejects.toMatchObject({ statusCode: 422, code: ErrorCodes.CHAIN_INVALID_HASH });
      expect(horizon.client.loadAccount).not.toHaveBeenCalled();
    });
  });

  describe('tokenize → anchorEvent mapping', () => {
    const shipment = {
      shipmentId: SHIPMENT_ID,
      trackingNumber: 'NVN-123456',
      origin: 'Lagos',
      destination: 'Accra',
    };

    it('anchors a deterministic hash of the tokenized fields', async () => {
      const input = {
        shipment_id: shipment.shipmentId,
        data_hash: generateDataHash(shipment),
        actor: signer.publicKey(),
      };
      expect(input).toEqual({
        shipment_id: SHIPMENT_ID,
        data_hash: generateDataHash(shipment),
        actor: signer.publicKey(),
      });

      const result = await adapter.anchorEvent(input);
      expect(result.simulated).toBe(true);
      expect(manageDataOps(horizon.submitted[0]!)).toEqual([
        { name: `telemetry:${SHIPMENT_ID}`, value: input.data_hash },
      ]);
    });
  });

  describe('releaseEscrow (v2 per-shipment flow)', () => {
    it('records the release via manage-data and returns a simulated receipt', async () => {
      const result = await adapter.releaseEscrow({
        caller: signer.publicKey(),
        shipment_id: SHIPMENT_ID,
      });

      const [tx] = horizon.submitted;
      const ops = manageDataOps(tx!);
      expect(ops).toHaveLength(1);
      expect(ops[0]!.name).toBe(`release:${SHIPMENT_ID}`);
      expect(ops[0]!.value).toMatch(/^[0-9a-f]{64}$/);
      expect(tx!.memo.type).toBe('hash');
      expect(result).toEqual({
        txHash: tx!.hash().toString('hex'),
        ledger: 1001,
        simulated: true,
        shipmentId: SHIPMENT_ID,
      });
    });

    it('rejects with AppError(502, ERR_CHAIN_UNKNOWN) instead of resolving { success: false }', async () => {
      horizon.client.submitTransaction.mockRejectedValueOnce(new Error('tx_bad_seq'));
      const promise = adapter.releaseEscrow({
        caller: signer.publicKey(),
        shipment_id: SHIPMENT_ID,
      });
      await expect(promise).rejects.toBeInstanceOf(AppError);
      await expect(promise).rejects.toMatchObject({
        statusCode: 502,
        code: ErrorCodes.CHAIN_UNKNOWN,
      });
    });

    it('rejects a malformed caller with ERR_CHAIN_UNAUTHORIZED', async () => {
      await expect(
        adapter.releaseEscrow({ caller: 'not-an-address', shipment_id: SHIPMENT_ID })
      ).rejects.toMatchObject({ statusCode: 422, code: ErrorCodes.CHAIN_UNAUTHORIZED });
    });
  });

  it('rejects every method with ERR_CHAIN_UNKNOWN when the signer key is missing', async () => {
    const unconfigured = new SimulatedAdapter({
      horizon: horizon.client,
      secretKey: '',
      networkPassphrase: PASSPHRASE,
    });
    const expected = { statusCode: 500, code: ErrorCodes.CHAIN_UNKNOWN };
    await expect(
      unconfigured.anchorEvent({
        shipment_id: SHIPMENT_ID,
        data_hash: HASH_A,
        actor: signer.publicKey(),
      })
    ).rejects.toMatchObject(expected);
    await expect(
      unconfigured.releaseEscrow({ caller: signer.publicKey(), shipment_id: SHIPMENT_ID })
    ).rejects.toMatchObject(expected);
    await expect(collect(unconfigured.streamEvents())).rejects.toMatchObject(expected);
  });

  describe('streamEvents', () => {
    beforeEach(async () => {
      await adapter.anchorEvent({
        shipment_id: SHIPMENT_ID,
        data_hash: HASH_A,
        actor: signer.publicKey(),
      });
      await adapter.releaseEscrow({ caller: signer.publicKey(), shipment_id: SHIPMENT_ID });
      await adapter.anchorEvent({
        shipment_id: 'ship_2',
        data_hash: HASH_B,
        actor: signer.publicKey(),
      });
    });

    it('replays anchor writes as spec-valid anchor events (releases are not fabricated)', async () => {
      const events = await collect(adapter.streamEvents());

      expect(events.map(e => e.topic)).toEqual([
        ['anchor', SHIPMENT_ID],
        ['anchor', 'ship_2'],
      ]);
      for (const e of events) expect(ChainEventSchema.safeParse(e).success).toBe(true);
      expect(events[0]).toMatchObject({
        id: horizon.records[0]!.paging_token,
        tx_hash: horizon.records[0]!.hash,
        ledger: 1001,
        schema_version: 2,
        event_counter: 1,
        idempotency_key: buildIdempotencyKey({
          shipmentId: SHIPMENT_ID,
          eventType: 'anchor',
          eventCounter: 1,
        }),
        data: [
          HASH_A,
          1001,
          2,
          1,
          buildIdempotencyKey({
            shipmentId: SHIPMENT_ID,
            eventType: 'anchor',
            eventCounter: 1,
          }),
        ],
      });
      expect(StrKey.isValidContract(events[0]!.contract_id)).toBe(true);
      expect(StrKey.decodeContract(events[0]!.contract_id).equals(Buffer.alloc(32))).toBe(true);
    });

    it('resumes strictly after the cursor', async () => {
      const [first] = await collect(adapter.streamEvents());
      const resumed = await collect(adapter.streamEvents(first!.id));
      expect(resumed.map(e => e.topic[1])).toEqual(['ship_2']);
      expect(horizon.client.listTransactions).toHaveBeenLastCalledWith(
        signer.publicKey(),
        first!.id,
        200
      );
    });

    it('skips failed transactions', async () => {
      horizon.records[0]!.successful = false;
      const events = await collect(adapter.streamEvents());
      expect(events.map(e => e.topic[1])).toEqual(['ship_2']);
    });

    it('pages through Horizon until a short page', async () => {
      const template = horizon.records[0]!;
      horizon.records.length = 0;
      for (let i = 0; i < 250; i++) {
        horizon.records.push({ ...template, paging_token: String(10_000 + i) });
      }
      const events = await collect(adapter.streamEvents());
      expect(events).toHaveLength(250);
      expect(horizon.client.listTransactions).toHaveBeenCalledTimes(2);
    });

    it('wraps Horizon read failures as ERR_CHAIN_UNKNOWN', async () => {
      horizon.client.listTransactions.mockRejectedValueOnce(new Error('503'));
      await expect(collect(adapter.streamEvents())).rejects.toMatchObject({
        statusCode: 502,
        code: ErrorCodes.CHAIN_UNKNOWN,
      });
    });
  });
});
