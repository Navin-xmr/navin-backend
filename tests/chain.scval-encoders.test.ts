import { describe, expect, it } from '@jest/globals';
import { Keypair } from '@stellar/stellar-sdk';

import {
  decodeAddress,
  decodeBytesN32,
  decodeI128String,
  decodeMilestoneVec,
  decodeRole,
  decodeShipmentStatus,
  decodeSymbol,
  decodeU64,
} from '../src/services/chain/decoders.js';
import {
  encodeAddress,
  encodeBytesN32,
  encodeI128,
  encodeMilestoneVec,
  encodeRole,
  encodeShipmentStatus,
  encodeSymbol,
  encodeU64,
} from '../src/services/chain/encoders.js';
import type { Milestone } from '../src/shared/types/chain.js';

describe('Soroban ScVal encoders and decoders', () => {
  it('round-trips u64 and i128 boundaries without precision loss', () => {
    const u64Max = '18446744073709551615';
    const i128Values = [
      '-170141183460469231731687303715884105728',
      '170141183460469231731687303715884105727',
    ];

    expect(decodeU64(encodeU64(u64Max))).toBe(u64Max);
    for (const value of i128Values) {
      expect(decodeI128String(encodeI128(value))).toBe(value);
    }
  });

  it('round-trips account and contract addresses, bytes, and symbols', () => {
    const account = Keypair.random().publicKey();
    const contract = 'CACAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAINCW';
    const hash = 'a1'.repeat(32);

    expect(decodeAddress(encodeAddress(account))).toBe(account);
    expect(decodeAddress(encodeAddress(contract))).toBe(contract);
    expect(decodeBytesN32(encodeBytesN32(hash))).toBe(hash);
    expect(decodeSymbol(encodeSymbol('DELIVERED_1'))).toBe('DELIVERED_1');
  });

  it('round-trips milestone vectors and enum variants', () => {
    const milestones: Milestone[] = [
      ['CREATED', 0],
      ['DELIVERED', 0xffffffff],
    ];

    expect(decodeMilestoneVec(encodeMilestoneVec(milestones))).toEqual(milestones);
    expect(decodeShipmentStatus(encodeShipmentStatus('Delivered'))).toBe('Delivered');
    expect(decodeRole(encodeRole('DRIVER'))).toBe('DRIVER');
  });

  it('rejects invalid encoder values with typed validation errors', () => {
    expect(() => encodeU64('18446744073709551616')).toThrow(
      expect.objectContaining({ statusCode: 422 })
    );
    expect(() => encodeI128('170141183460469231731687303715884105728')).toThrow(
      expect.objectContaining({ statusCode: 422 })
    );
    expect(() => encodeAddress('not-an-address')).toThrow(
      expect.objectContaining({ statusCode: 422 })
    );
    expect(() => encodeBytesN32('a1')).toThrow(expect.objectContaining({ statusCode: 422 }));
  });
});
