import { describe, expect, it, beforeEach } from '@jest/globals';
import mongoose from 'mongoose';
import { IndexerDeadLetterModel } from '../src/workers/indexer-dead-letter.model.js';
import { ShipmentTemplate } from '../src/modules/shipment-templates/shipment-templates.model.js';

const letter = (cursor: string, deletedAt: Date | null = null) => ({
  cursor,
  contractId: 'C1',
  rawPayload: { a: 1 },
  candidatePayload: { b: 2 },
  error: 'boom',
  deletedAt,
});

const template = (name: string, deletedAt: Date | null = null) => ({
  name,
  fields: { origin: 'A', destination: 'B' },
  organizationId: new mongoose.Types.ObjectId(),
  deletedAt,
});

describe('IndexerDeadLetterModel soft-delete + isoDatePlugin', () => {
  beforeEach(async () => {
    await IndexerDeadLetterModel.collection.deleteMany({});
  });

  it('declares deletedAt defaulting to null', async () => {
    expect(IndexerDeadLetterModel.schema.paths.deletedAt).toBeDefined();
    const doc = await IndexerDeadLetterModel.create(letter('c0'));
    expect(doc.deletedAt).toBeNull();
  });

  it('excludes soft-deleted docs from find, findOne, countDocuments and aggregate', async () => {
    await IndexerDeadLetterModel.create([letter('live'), letter('gone', new Date())]);

    expect((await IndexerDeadLetterModel.find({})).map(d => d.cursor)).toEqual(['live']);
    expect(await IndexerDeadLetterModel.findOne({ cursor: 'gone' })).toBeNull();
    expect(await IndexerDeadLetterModel.countDocuments({})).toBe(1);
    const agg = await IndexerDeadLetterModel.aggregate([{ $group: { _id: null, n: { $sum: 1 } } }]);
    expect(agg[0].n).toBe(1);
  });

  it('serialises dates as ISO 8601 strings via isoDatePlugin', async () => {
    const doc = await IndexerDeadLetterModel.create(letter('iso'));
    const json = doc.toJSON() as unknown as Record<string, unknown>;
    expect(typeof json.createdAt).toBe('string');
    expect(new Date(json.createdAt as string).toISOString()).toBe(json.createdAt);
  });
});

describe('ShipmentTemplate aggregate soft-delete', () => {
  beforeEach(async () => {
    await ShipmentTemplate.collection.deleteMany({});
  });

  it('aggregate excludes soft-deleted templates', async () => {
    await ShipmentTemplate.create([template('live'), template('gone', new Date())]);

    const rows = await ShipmentTemplate.aggregate([{ $project: { name: 1 } }]);
    expect(rows.map(r => r.name)).toEqual(['live']);
    const counted = await ShipmentTemplate.aggregate([{ $count: 'n' }]);
    expect(counted[0].n).toBe(1);
  });

  it('find still excludes soft-deleted templates', async () => {
    await ShipmentTemplate.create([template('live'), template('gone', new Date())]);
    expect(await ShipmentTemplate.countDocuments({})).toBe(1);
  });
});
