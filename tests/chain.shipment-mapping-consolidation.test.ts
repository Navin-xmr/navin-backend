/**
 * P18-04 / #1199 — `chainshipmentmappings` is the single on-chain shipment id store:
 * repository behaviour plus the migration that merges `shipmentchainids` into it.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import mongoose, { Types } from 'mongoose';

import { up, down } from '../migrations/20261222000000-consolidate-chain-shipment-mappings.js';
import {
  ChainShipmentIdCounter,
  ChainShipmentMapping,
  type ChainNetwork,
} from '../src/modules/shipments/chainShipmentMapping.model.js';
import {
  allocateChainShipmentMapping,
  readChainShipmentMapping,
  recordChainShipmentAnchor,
  recordShipmentCreatedEvent,
} from '../src/modules/shipments/chainShipmentMapping.repo.js';
import { Shipment } from '../src/modules/shipments/shipments.model.js';
import { parseChainEvent, type ShipmentCreatedEvent } from '../src/shared/types/chain.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const fixtures = JSON.parse(
  readFileSync(join(__dirname, 'fixtures/chain/events.json'), 'utf8')
) as { events: { shipment_created: { topic: [string, string] } } };

const U64 = /^(0|[1-9][0-9]*)$/;
const HEX_ID = '65f1a2b3c4d5e6f708192a3b';

function createdEvent(chainShipmentId: string): ShipmentCreatedEvent {
  const raw = structuredClone(fixtures.events.shipment_created);
  raw.topic[1] = chainShipmentId;
  return parseChainEvent(raw) as ShipmentCreatedEvent;
}

function database() {
  const db = mongoose.connection.db;
  if (!db) throw new Error('MongoDB is not connected');
  return db;
}

const mappings = () => database().collection('chainshipmentmappings');
const legacy = () => database().collection('shipmentchainids');
const counters = () =>
  database().collection<{ _id: string; sequence: number }>('shipmentchainidsequences');

async function insertShipment(): Promise<string> {
  const _id = new Types.ObjectId();
  await Shipment.collection.insertOne({ _id, trackingNumber: `TRK-${_id.toString()}` });
  return _id.toString();
}

async function dropIfExists(name: string): Promise<void> {
  const found = await database().listCollections({ name }).toArray();
  if (found.length > 0) await database().dropCollection(name);
}

async function resetMappingCollections(): Promise<void> {
  await dropIfExists('chainshipmentmappings');
  await dropIfExists('shipmentchainids');
  await dropIfExists('shipmentchainidsequences');
}

describe('chain shipment mapping repository', () => {
  beforeAll(async () => {
    await resetMappingCollections();
    await ChainShipmentMapping.init();
    await ChainShipmentMapping.createIndexes();
    await ChainShipmentIdCounter.init();
  });

  afterEach(async () => {
    await mappings().deleteMany({});
    await counters().deleteMany({});
    await Shipment.collection.deleteMany({});
  });

  const allocate = (shipmentId: string, network: ChainNetwork = 'testnet') =>
    allocateChainShipmentMapping({ shipmentId, network });
  const read = (shipmentId: string, network: ChainNetwork = 'testnet') =>
    readChainShipmentMapping({ shipmentId, network });
  const record = (chainShipmentId: string, shipmentId: string | null) =>
    recordShipmentCreatedEvent({
      network: 'testnet',
      event: createdEvent(chainShipmentId),
      shipmentId,
    });

  it('allocates a MAPPED u64 row idempotently', async () => {
    const shipmentId = await insertShipment();

    const first = await allocate(shipmentId);
    const second = await allocate(shipmentId);

    expect(first.chainShipmentId).toMatch(U64);
    expect(second).toEqual(first);
    const rows = await mappings().find({}).toArray();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'MAPPED', network: 'testnet' });
    expect(String(rows[0].shipmentId)).toBe(shipmentId);
  });

  it('gives concurrent allocators of one shipment the same id', async () => {
    const shipmentId = await insertShipment();

    const [a, b] = await Promise.all([allocate(shipmentId), allocate(shipmentId)]);

    expect(a.chainShipmentId).toBe(b.chainShipmentId);
    expect(await mappings().countDocuments({})).toBe(1);
  });

  it('continues from the existing shipmentchainidsequences counter', async () => {
    await counters().insertOne({ _id: 'shipment_chain_id:testnet', sequence: 41 });
    const shipmentId = await insertShipment();

    expect((await allocate(shipmentId)).chainShipmentId).toBe('42');
    expect(await counters().findOne({ _id: 'shipment_chain_id:testnet' })).toMatchObject({
      sequence: 42,
    });
  });

  it('skips an id already held by an indexed quarantined row', async () => {
    await record('1', null);
    const shipmentId = await insertShipment();

    expect((await allocate(shipmentId)).chainShipmentId).toBe('2');
    expect(await mappings().findOne({ chainShipmentId: '1' })).toMatchObject({
      status: 'QUARANTINED',
      shipmentId: null,
    });
  });

  it('quarantines an unresolved event and links the same row on replay', async () => {
    await record('77', null);
    expect(await mappings().findOne({})).toMatchObject({
      chainShipmentId: '77',
      status: 'QUARANTINED',
      shipmentId: null,
    });

    const shipmentId = await insertShipment();
    await record('77', shipmentId);

    const rows = await mappings().find({}).toArray();
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('MAPPED');
    expect(String(rows[0].shipmentId)).toBe(shipmentId);
  });

  it('keeps a hex event id quarantined and never allocates it', async () => {
    const shipmentId = await insertShipment();
    await record(HEX_ID, shipmentId);

    expect(await mappings().findOne({ chainShipmentId: HEX_ID })).toMatchObject({
      status: 'QUARANTINED',
      shipmentId: null,
    });

    const allocated = await allocate(shipmentId);
    expect(allocated.chainShipmentId).toMatch(U64);
    expect(allocated.chainShipmentId).not.toBe(HEX_ID);
  });

  it('does not re-point an id owned by a different shipment', async () => {
    const owner = await insertShipment();
    const other = await insertShipment();
    const { chainShipmentId } = await allocate(owner);

    await record(chainShipmentId, other);

    const rows = await mappings().find({}).toArray();
    expect(rows).toHaveLength(1);
    expect(String(rows[0].shipmentId)).toBe(owner);
    expect(await read(other)).toBeNull();
  });

  it('quarantines a second id for an already mapped shipment', async () => {
    const shipmentId = await insertShipment();
    const { chainShipmentId } = await allocate(shipmentId);

    await record('999', shipmentId);

    expect(await mappings().findOne({ chainShipmentId: '999' })).toMatchObject({
      status: 'QUARANTINED',
      shipmentId: null,
    });
    expect((await read(shipmentId))?.chainShipmentId).toBe(chainShipmentId);
  });

  it('adds event evidence without changing the id or recorded txHash', async () => {
    const shipmentId = await insertShipment();
    const { chainShipmentId } = await allocate(shipmentId);
    await recordChainShipmentAnchor(
      { shipmentId, network: 'testnet' },
      { txHash: 'anchored-tx', ledger: 5 }
    );
    const event = createdEvent(chainShipmentId);

    await record(chainShipmentId, shipmentId);

    const rows = await mappings().find({}).toArray();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      chainShipmentId,
      status: 'MAPPED',
      sender: event.data[0],
      receiver: event.data[1],
      dataHash: event.data[2],
      txHash: 'anchored-tx',
      ledger: 5,
    });
  });

  it('lets the same u64 coexist on testnet and public', async () => {
    const shipmentId = await insertShipment();

    const testnet = await allocate(shipmentId, 'testnet');
    const mainnet = await allocate(shipmentId, 'public');

    expect(testnet.chainShipmentId).toBe(mainnet.chainShipmentId);
    expect(await mappings().countDocuments({ chainShipmentId: testnet.chainShipmentId })).toBe(2);
  });
});

describe('consolidate-chain-shipment-mappings migration', () => {
  const originalNetwork = process.env.STELLAR_NETWORK;
  const createdAt = new Date('2026-01-01T00:00:00Z');
  const later = new Date('2026-02-01T00:00:00Z');

  beforeEach(async () => {
    process.env.STELLAR_NETWORK = 'testnet';
    await resetMappingCollections();
    await Shipment.collection.deleteMany({});
  });

  afterAll(async () => {
    if (originalNetwork === undefined) delete process.env.STELLAR_NETWORK;
    else process.env.STELLAR_NETWORK = originalNetwork;
    await resetMappingCollections();
    await ChainShipmentMapping.createIndexes();
  });

  /** A pre-migration indexed row: no `network`. */
  const indexedRow = (
    chainShipmentId: string,
    shipmentId: Types.ObjectId,
    extra: Record<string, unknown> = {}
  ) => ({
    chainShipmentId,
    shipmentId,
    status: 'MAPPED',
    contractId: 'indexed-contract',
    sender: 'sender',
    receiver: 'receiver',
    dataHash: `hash-${chainShipmentId}`,
    txHash: `indexed-tx-${chainShipmentId}`,
    ledger: 100,
    deletedAt: null,
    createdAt,
    updatedAt: createdAt,
    ...extra,
  });

  const legacyRow = (
    chainShipmentId: string,
    shipmentId: Types.ObjectId,
    extra: Record<string, unknown> = {}
  ) => ({
    chainShipmentId,
    shipmentId,
    network: 'testnet',
    deletedAt: null,
    createdAt,
    updatedAt: createdAt,
    ...extra,
  });

  async function seedOldState(
    indexed: Record<string, unknown>[],
    allocated: Record<string, unknown>[]
  ): Promise<void> {
    await mappings().createIndex(
      { chainShipmentId: 1 },
      { unique: true, name: 'chainShipmentId_1' }
    );
    if (indexed.length > 0) await mappings().insertMany(indexed);
    if (allocated.length > 0) await legacy().insertMany(allocated);
  }

  const byId = (chainShipmentId: string) => mappings().findOne({ chainShipmentId });
  const snapshot = () => mappings().find({}).sort({ chainShipmentId: 1 }).toArray();
  const indexNames = async () => (await mappings().indexes()).map(index => index.name);

  async function expectNewIndexes(): Promise<void> {
    const indexes = await mappings().indexes();
    const names = indexes.map(index => index.name);
    expect(names).not.toContain('chainShipmentId_1');
    expect(indexes.find(index => index.name === 'network_1_chainShipmentId_1')).toMatchObject({
      key: { network: 1, chainShipmentId: 1 },
      unique: true,
    });
    expect(indexes.find(index => index.name === 'network_1_shipmentId_1')).toMatchObject({
      key: { network: 1, shipmentId: 1 },
      unique: true,
      partialFilterExpression: { shipmentId: { $type: 'objectId' } },
    });
  }

  it('copies a plain legacy row with its id, anchor fields and createdAt', async () => {
    const shipmentId = new Types.ObjectId();
    await seedOldState(
      [],
      [legacyRow('5', shipmentId, { contractId: 'c', txHash: 'tx', ledger: 9 })]
    );

    await up(database());

    expect(await byId('5')).toMatchObject({
      network: 'testnet',
      shipmentId,
      status: 'MAPPED',
      contractId: 'c',
      txHash: 'tx',
      ledger: 9,
      createdAt,
      deletedAt: null,
    });
  });

  it('unlinks a hex-linked row without deleting it', async () => {
    const shipmentId = new Types.ObjectId();
    await seedOldState([indexedRow(HEX_ID, shipmentId)], []);

    await up(database());

    expect(await byId(HEX_ID)).toMatchObject({
      network: 'testnet',
      shipmentId: null,
      status: 'QUARANTINED',
    });
  });

  it('keeps the legacy id when an indexed row gives the shipment another id', async () => {
    const shipmentId = new Types.ObjectId();
    await seedOldState([indexedRow('900', shipmentId)], [legacyRow('5', shipmentId)]);

    await up(database());

    expect(await byId('5')).toMatchObject({ shipmentId, status: 'MAPPED' });
    expect(await byId('900')).toMatchObject({ shipmentId: null, status: 'QUARANTINED' });
  });

  it('keeps the legacy owner of an id and drops foreign txHash/ledger', async () => {
    const owner = new Types.ObjectId();
    const other = new Types.ObjectId();
    await seedOldState([indexedRow('7', other)], [legacyRow('7', owner)]);

    await up(database());

    const rows = await mappings().find({}).toArray();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ shipmentId: owner, status: 'MAPPED' });
    expect(rows[0]).not.toHaveProperty('txHash');
    expect(rows[0]).not.toHaveProperty('ledger');
    expect(rows[0]._unlinkedShipmentId).toEqual(other);

    await down(database());

    expect(await byId('7')).toMatchObject({ shipmentId: other, status: 'MAPPED' });
    expect(await legacy().findOne({ shipmentId: owner })).toMatchObject({ chainShipmentId: '7' });
  });

  it('keeps the earliest of duplicate indexed ids for one shipment', async () => {
    const shipmentId = new Types.ObjectId();
    await seedOldState(
      [
        indexedRow('11', shipmentId, { createdAt: later }),
        indexedRow('12', shipmentId, { createdAt }),
      ],
      []
    );

    await up(database());

    expect(await byId('12')).toMatchObject({ shipmentId, status: 'MAPPED' });
    expect(await byId('11')).toMatchObject({ shipmentId: null, status: 'QUARANTINED' });
  });

  it('replaces the old index with both unique indexes, which are enforced', async () => {
    const shipmentId = new Types.ObjectId();
    await seedOldState([indexedRow('1', shipmentId)], []);

    await up(database());

    await expectNewIndexes();
    await expect(
      mappings().insertOne({ network: 'testnet', chainShipmentId: '1' })
    ).rejects.toMatchObject({ code: 11000 });
    await expect(
      mappings().insertOne({ network: 'testnet', chainShipmentId: '2', shipmentId })
    ).rejects.toMatchObject({ code: 11000 });
    await expect(
      mappings().insertOne({ network: 'public', chainShipmentId: '1', shipmentId })
    ).resolves.toBeDefined();
  });

  it('works when the collections do not exist', async () => {
    await up(database());

    expect(await mappings().countDocuments({})).toBe(0);
    await expectNewIndexes();
  });

  it('works when the collections are empty', async () => {
    await database().createCollection('chainshipmentmappings');
    await database().createCollection('shipmentchainids');

    await up(database());

    expect(await mappings().countDocuments({})).toBe(0);
    await expectNewIndexes();
  });

  it('gives the same rows when run twice', async () => {
    const a = new Types.ObjectId();
    const b = new Types.ObjectId();
    const c = new Types.ObjectId();
    await seedOldState(
      [
        indexedRow('900', a),
        indexedRow(HEX_ID, b),
        indexedRow('11', c, { createdAt: later }),
        indexedRow('12', c),
      ],
      [legacyRow('5', a), legacyRow('6', b, { txHash: 'tx', ledger: 3 })]
    );

    await up(database());
    const first = await snapshot();
    await up(database());

    expect(await snapshot()).toEqual(first);
    await expectNewIndexes();
  });

  it('down copies new allocations back, restores links and the old index', async () => {
    const conflicted = new Types.ObjectId();
    const hexLinked = new Types.ObjectId();
    await seedOldState(
      [indexedRow('900', conflicted), indexedRow(HEX_ID, hexLinked)],
      [legacyRow('5', conflicted)]
    );
    await counters().insertOne({ _id: 'shipment_chain_id:testnet', sequence: 5 });
    await up(database());

    const fresh = await insertShipment();
    const allocated = await allocateChainShipmentMapping({
      shipmentId: fresh,
      network: 'testnet',
    });

    await down(database());

    expect(await legacy().findOne({ shipmentId: new Types.ObjectId(fresh) })).toMatchObject({
      network: 'testnet',
      chainShipmentId: allocated.chainShipmentId,
    });
    expect(await legacy().findOne({ shipmentId: conflicted })).toMatchObject({
      chainShipmentId: '5',
    });
    expect(await byId('900')).toMatchObject({ shipmentId: conflicted, status: 'MAPPED' });
    expect(await byId(HEX_ID)).toMatchObject({ shipmentId: hexLinked, status: 'MAPPED' });
    for (const row of await snapshot()) {
      expect(row).not.toHaveProperty('network');
      expect(row).not.toHaveProperty('_unlinkedShipmentId');
    }

    const names = await indexNames();
    expect(names).toContain('chainShipmentId_1');
    expect(names).not.toContain('network_1_chainShipmentId_1');
    expect(names).not.toContain('network_1_shipmentId_1');
  });
});
