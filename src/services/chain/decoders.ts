/**
 * ScVal → JS decoders for shipment-contract read results (P12-14).
 *
 * Each decoder checks the ScVal's type before converting, so a contract that
 * returns something unexpected fails loudly with ERR_CHAIN_UNKNOWN instead of
 * leaking a wrongly-typed value to callers.
 */
import { scValToNative, xdr } from '@stellar/stellar-sdk';

import { AppError, ErrorCodes } from '../../shared/http/errors.js';
import { MilestoneVecSchema, RoleSchema } from '../../shared/types/chain.js';
import type { Milestone, Role } from '../../shared/types/chain.js';
import {
  CHAIN_SHIPMENT_STATUSES,
  type ChainShipmentRecord,
  type ChainShipmentStatus,
} from './types.js';

function decodeError(expected: string, value: xdr.ScVal): AppError {
  return new AppError(
    502,
    `Unexpected contract return value: expected ${expected}, got ${value.switch().name}`,
    ErrorCodes.CHAIN_UNKNOWN
  );
}

export function decodeU32(value: xdr.ScVal): number {
  if (value.switch() !== xdr.ScValType.scvU32()) throw decodeError('u32', value);
  return value.u32();
}

export function decodeU64(value: xdr.ScVal): string {
  if (value.switch() !== xdr.ScValType.scvU64()) throw decodeError('u64', value);
  return value.u64().toString();
}

export function decodeI128(value: xdr.ScVal): bigint {
  if (value.switch() !== xdr.ScValType.scvI128()) throw decodeError('i128', value);
  return scValToNative(value) as bigint;
}

/** String form pairs with encodeI128 and preserves stroops without precision loss. */
export function decodeI128String(value: xdr.ScVal): string {
  return decodeI128(value).toString();
}

export function decodeBytesN32(value: xdr.ScVal): string {
  if (value.switch() !== xdr.ScValType.scvBytes()) throw decodeError('BytesN<32>', value);
  const bytes = value.bytes();
  if (bytes.length !== 32) throw decodeError('BytesN<32>', value);
  return Buffer.from(bytes).toString('hex');
}

export function decodeSymbol(value: xdr.ScVal): string {
  if (value.switch() !== xdr.ScValType.scvSymbol()) throw decodeError('Symbol', value);
  return value.sym().toString();
}

export function decodeMilestoneVec(value: xdr.ScVal): Milestone[] {
  if (value.switch() !== xdr.ScValType.scvVec()) throw decodeError('Vec<(Symbol,u32)>', value);
  const items = value.vec();
  if (!items) throw decodeError('Vec<(Symbol,u32)>', value);
  const decoded = items.map(item => {
    if (item.switch() !== xdr.ScValType.scvVec()) throw decodeError('(Symbol,u32)', item);
    const pair = item.vec();
    if (!pair || pair.length !== 2) throw decodeError('(Symbol,u32)', item);
    return [decodeSymbol(pair[0]), decodeU32(pair[1])] as const;
  });
  const parsed = MilestoneVecSchema.safeParse(decoded);
  if (!parsed.success) throw decodeError('Vec<(Symbol,u32)>', value);
  return parsed.data;
}

export function decodeAddress(value: xdr.ScVal): string {
  if (value.switch() !== xdr.ScValType.scvAddress()) throw decodeError('address', value);
  return scValToNative(value) as string;
}

/**
 * Soroban encodes a unit enum variant as a one-element vec holding its name
 * symbol, e.g. `ShipmentStatus::InTransit` → `Vec[Symbol("InTransit")]`.
 */
export function decodeShipmentStatus(value: xdr.ScVal): ChainShipmentStatus {
  const items = value.switch() === xdr.ScValType.scvVec() ? value.vec() : null;
  const tag = items?.length === 1 ? items[0] : undefined;
  if (!tag || tag.switch() !== xdr.ScValType.scvSymbol()) {
    throw decodeError('ShipmentStatus enum', value);
  }
  const name = tag.sym().toString();
  if (!(CHAIN_SHIPMENT_STATUSES as readonly string[]).includes(name)) {
    throw new AppError(502, `Unknown ShipmentStatus variant: ${name}`, ErrorCodes.CHAIN_UNKNOWN);
  }
  return name as ChainShipmentStatus;
}

export function decodeRole(value: xdr.ScVal): Role {
  const items = value.switch() === xdr.ScValType.scvVec() ? value.vec() : null;
  const tag = items?.length === 1 ? items[0] : undefined;
  if (!tag || tag.switch() !== xdr.ScValType.scvSymbol()) throw decodeError('Role enum', value);
  const parsed = RoleSchema.safeParse(tag.sym().toString());
  if (!parsed.success) throw decodeError('Role enum', value);
  return parsed.data;
}

/**
 * Decode a contract `Option<T>`: `None` is `ScVal::Void` and becomes `null`;
 * `Some(x)` is `x` itself and goes through `decodeSome`.
 */
export function decodeOption<T>(value: xdr.ScVal, decodeSome: (v: xdr.ScVal) => T): T | null {
  return value.switch() === xdr.ScValType.scvVoid() ? null : decodeSome(value);
}

/**
 * `Shipment` struct (an ScMap keyed by field-name symbols) → plain object.
 * `Option::None` fields (`ScVal::Void`) come out as `null`.
 */
export function decodeShipment(value: xdr.ScVal): ChainShipmentRecord {
  if (value.switch() !== xdr.ScValType.scvMap()) throw decodeError('Shipment struct', value);
  return Object.freeze(scValToNative(value) as Record<string, unknown>);
}
