import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from '@jest/globals';
import { xdr } from '@stellar/stellar-sdk';

import { encodeAnchorArgs } from '../src/services/chain/contract-encoding.js';
import { decodeDeliveryEvent } from '../src/services/chain/eventDecoder.js';
import { parseChainEvent } from '../src/shared/types/chain.js';

interface ConformanceFixture {
  spec_version: string;
  source: { repository: string; commit: string; path: string };
  vectors: {
    anchor: {
      input: { shipment_id: string; data_hash: string; actor: string };
      scval_xdr: string[];
    };
    delivery_success: {
      topic_xdr: string;
      value_xdr: string;
      decoded_event: Record<string, unknown>;
    };
  };
}

const fixturesDir = join(process.cwd(), 'tests/fixtures/chain');
const conformance = JSON.parse(
  readFileSync(join(fixturesDir, 'conformance.json'), 'utf8')
) as ConformanceFixture;
const provenance = JSON.parse(
  readFileSync(join(fixturesDir, 'provenance.json'), 'utf8')
) as ConformanceFixture['source'];

describe('contract golden-vector conformance', () => {
  it('fixture provenance matches the contracts repo snapshot source', () => {
    expect(conformance.source).toEqual(provenance);
  });

  it('encodes anchor arguments to the canonical ScVal XDR vectors', () => {
    const encoded = encodeAnchorArgs(conformance.vectors.anchor.input).map(value =>
      value.toXDR('base64')
    );
    expect(encoded).toEqual(conformance.vectors.anchor.scval_xdr);

    const mutated = [...conformance.vectors.anchor.scval_xdr];
    mutated[0] = 'AAAA';
    expect(encoded).not.toEqual(mutated);
  });

  it('decodes delivery_success ScVals to the canonical event row', () => {
    const vector = conformance.vectors.delivery_success;
    const decoded = decodeDeliveryEvent({
      topic: [xdr.ScVal.fromXDR(vector.topic_xdr, 'base64')],
      value: xdr.ScVal.fromXDR(vector.value_xdr, 'base64'),
    });
    expect(decoded).not.toBeNull();

    const event = parseChainEvent({
      id: vector.decoded_event.id,
      contract_id: vector.decoded_event.contract_id,
      tx_hash: vector.decoded_event.tx_hash,
      ledger: vector.decoded_event.ledger,
      ledger_closed_at: vector.decoded_event.ledger_closed_at,
      ...decoded,
    });
    expect(event).toEqual(vector.decoded_event);
  });
});
