/**
 * Validated TypeScript-to-ScVal encoders for the shipment contract's primitive
 * argument types. Monetary values are integer stroops represented as strings.
 */
import { Address, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import type { ZodType } from 'zod';

import { AppError, ErrorCodes } from '../../shared/http/errors.js';
import {
  AddressSchema,
  Bytes32HexSchema,
  I128Schema,
  MilestoneVecSchema,
  RoleSchema,
  ShipmentStatusSchema,
  SymbolSchema,
  U64StringSchema,
} from '../../shared/types/chain.js';
import type { Milestone, Role, ShipmentStatusName } from '../../shared/types/chain.js';

function invalidInput(type: string): AppError {
  return new AppError(422, `Invalid ${type} encoder input`, ErrorCodes.VALIDATION_ERROR);
}

function parseInput<T>(schema: ZodType<T>, value: unknown, type: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw invalidInput(type);
  return parsed.data;
}

export function encodeU64(value: string): xdr.ScVal {
  const parsed = parseInput(U64StringSchema, value, 'u64');
  return nativeToScVal(BigInt(parsed), { type: 'u64' });
}

/** Encodes exact integer stroops; no JavaScript number conversion is used. */
export function encodeI128(value: string): xdr.ScVal {
  const parsed = parseInput(I128Schema, value, 'i128');
  return nativeToScVal(BigInt(parsed), { type: 'i128' });
}

export function encodeAddress(value: string): xdr.ScVal {
  const parsed = parseInput(AddressSchema, value, 'address');
  try {
    return new Address(parsed).toScVal();
  } catch {
    throw invalidInput('address');
  }
}

export function encodeBytesN32(value: string): xdr.ScVal {
  const parsed = parseInput(Bytes32HexSchema, value, 'BytesN<32>');
  return nativeToScVal(Buffer.from(parsed, 'hex'), { type: 'bytes' });
}

export function encodeSymbol(value: string): xdr.ScVal {
  const parsed = parseInput(SymbolSchema, value, 'Symbol');
  return nativeToScVal(parsed, { type: 'symbol' });
}

export function encodeMilestoneVec(value: Milestone[]): xdr.ScVal {
  const milestones = parseInput(MilestoneVecSchema, value, 'milestone vector');
  return xdr.ScVal.scvVec(
    milestones.map(([symbol, amount]) =>
      xdr.ScVal.scvVec([
        nativeToScVal(symbol, { type: 'symbol' }),
        nativeToScVal(amount, { type: 'u32' }),
      ])
    )
  );
}

function encodeUnitEnum(value: string, type: 'ShipmentStatus' | 'Role'): xdr.ScVal {
  const parsed =
    type === 'ShipmentStatus'
      ? parseInput(ShipmentStatusSchema, value, type)
      : parseInput(RoleSchema, value, type);
  return xdr.ScVal.scvVec([nativeToScVal(parsed, { type: 'symbol' })]);
}

export function encodeShipmentStatus(value: ShipmentStatusName): xdr.ScVal {
  return encodeUnitEnum(value, 'ShipmentStatus');
}

export function encodeRole(value: Role): xdr.ScVal {
  return encodeUnitEnum(value, 'Role');
}
