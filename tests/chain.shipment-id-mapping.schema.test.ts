/**
 * Schema-inspection tests for the P11-10 on-chain shipment id mapping models
 * (`ChainShipmentMapping`, `ChainShipmentIdCounter`).
 *
 * These assert the constraints that cannot be checked behaviourally without a live
 * MongoDB: the two unique indexes that arbitrate concurrent allocation / u64
 * collisions, and the counter's addressability by `_id`. No mocks — the real models
 * are imported and their schema definitions inspected.
 *
 * Behavioural allocate / read / conflict coverage lives in
 * `tests/chain.shipment-id-mapping.test.ts`.
 * Design: `docs/adr-objectid-chain-shipment-id.md`.
 */

import { describe, it, expect } from '@jest/globals';
import {
  ChainShipmentIdCounter,
  ChainShipmentMapping,
} from '../src/modules/shipments/chainShipmentMapping.model.js';

type IndexFields = Record<string, number>;

type IndexTuple = [Record<string, unknown>, Record<string, unknown> | undefined];

/** Structural view of a compiled model, cast through `unknown` to keep the suite type-safe. */
interface ModelView {
  modelName: string;
  schema: {
    indexes: () => unknown;
    paths: Record<string, unknown>;
  };
}

function schemaIndexes(model: unknown): IndexTuple[] {
  return (model as ModelView).schema.indexes() as IndexTuple[];
}

function schemaPaths(model: unknown): Record<string, unknown> {
  return (model as ModelView).schema.paths;
}

/** Exact-match lookup so `{ network: 1, shipmentId: 1 }` cannot be satisfied by a prefix. */
function matches(candidate: Record<string, unknown>, fields: IndexFields): boolean {
  const expected = Object.entries(fields);
  if (Object.keys(candidate).length !== expected.length) return false;
  return expected.every(([field, direction]) => candidate[field] === direction);
}

function findIndex(indexes: IndexTuple[], fields: IndexFields): IndexTuple | undefined {
  return indexes.find(([candidate]) => matches(candidate, fields));
}

function uniqueFieldSpecs(model: unknown): Record<string, unknown>[] {
  return schemaIndexes(model)
    .filter(([, options]) => options?.unique === true)
    .map(([fields]) => fields);
}

describe('ChainShipmentMapping — mapping uniqueness (P11-10)', () => {
  it('registers the mapping collection under its own model name', () => {
    expect((ChainShipmentMapping as unknown as ModelView).modelName).toBe('ChainShipmentMapping');
  });

  it('declares a unique { network: 1, shipmentId: 1 } index', () => {
    const match = findIndex(schemaIndexes(ChainShipmentMapping), { network: 1, shipmentId: 1 });

    expect(match).toBeDefined();
    expect(match?.[1]).toMatchObject({
      unique: true,
      partialFilterExpression: { shipmentId: { $type: 'objectId' } },
    });
  });

  it('declares a unique { network: 1, chainShipmentId: 1 } index', () => {
    const match = findIndex(schemaIndexes(ChainShipmentMapping), {
      network: 1,
      chainShipmentId: 1,
    });

    expect(match).toBeDefined();
    expect(match?.[1]).toMatchObject({ unique: true });
  });

  it('declares exactly those two unique indexes, so no accidental key constraint exists', () => {
    const fieldSpecs = uniqueFieldSpecs(ChainShipmentMapping);

    expect(fieldSpecs).toHaveLength(2);
    expect(fieldSpecs).toEqual(
      expect.arrayContaining([
        { network: 1, shipmentId: 1 },
        { network: 1, chainShipmentId: 1 },
      ])
    );
  });

  it('is soft-deletable by convention, matching the other domain models', () => {
    expect(schemaPaths(ChainShipmentMapping).deletedAt).toBeDefined();
  });
});

describe('ChainShipmentIdCounter — monotonic counter (P11-10)', () => {
  it('registers the counter under its own model name', () => {
    expect((ChainShipmentIdCounter as unknown as ModelView).modelName).toBe(
      'ChainShipmentIdCounter'
    );
  });

  it('keeps the original collection, so existing ids are never re-issued', () => {
    expect(ChainShipmentIdCounter.collection.name).toBe('shipmentchainidsequences');
  });

  it('declares no secondary index, so the counter is only addressed by `_id`', () => {
    expect(schemaIndexes(ChainShipmentIdCounter)).toEqual([]);
  });

  it('has no `deletedAt` path — the counter is infrastructure state and never recycled', () => {
    expect(schemaPaths(ChainShipmentIdCounter).deletedAt).toBeUndefined();
  });
});
