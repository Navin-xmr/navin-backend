import { Address, nativeToScVal, xdr } from '@stellar/stellar-sdk';

import type { AnchorEventInput } from './types.js';

/** Encode the contract's `anchor(shipment_id, data_hash, actor)` arguments. */
export function encodeAnchorArgs(input: AnchorEventInput): xdr.ScVal[] {
  return [
    nativeToScVal(input.shipment_id, { type: 'symbol' }),
    nativeToScVal(Buffer.from(input.data_hash, 'hex'), { type: 'bytes' }),
    new Address(input.actor).toScVal(),
  ];
}
