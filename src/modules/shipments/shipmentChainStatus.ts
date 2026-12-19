import { AppError, ErrorCodes } from '../../shared/http/errors.js';
import type { ShipmentStatusName } from '../../shared/types/chain.js';
import { ShipmentStatus } from '../../shared/types/shipment.js';

/**
 * Backend status → the contract `ShipmentStatus` it is anchored as (#1007).
 * `null` means the backend status has no on-chain equivalent and is not
 * submitted: the contract rejects same-state moves, so e.g. `OUT_FOR_DELIVERY`
 * (still `InTransit` on-chain) must not produce an `update_status` call, and
 * settlement is driven by the escrow functions, not by `update_status`.
 */
export const CHAIN_STATUS_BY_SHIPMENT_STATUS: Readonly<
  Record<ShipmentStatus, ShipmentStatusName | null>
> = {
  [ShipmentStatus.CREATED]: 'Created',
  [ShipmentStatus.PICKUP_CONFIRMED]: null,
  [ShipmentStatus.IN_TRANSIT]: 'InTransit',
  [ShipmentStatus.CUSTOMS_CLEARED]: 'AtCheckpoint',
  [ShipmentStatus.OUT_FOR_DELIVERY]: null,
  [ShipmentStatus.DELIVERED]: 'Delivered',
  [ShipmentStatus.SETTLEMENT_INITIATED]: null,
  [ShipmentStatus.SETTLEMENT_COMPLETED]: null,
  [ShipmentStatus.CANCELLED]: 'Cancelled',
};

/**
 * Mirror of `ShipmentStatus::is_valid_transition` in Navin-xmr/navin-contracts
 * (`contracts/shipment/src/types.rs`). Keep in sync with the contract: the
 * contract stays the source of truth, this only fails fast and saves a fee.
 */
export function isValidChainTransition(from: ShipmentStatusName, to: ShipmentStatusName): boolean {
  if (to === 'Cancelled') return from !== 'Delivered';
  if (to === 'Disputed') return from !== 'Cancelled' && from !== 'Delivered';
  switch (from) {
    case 'Created':
      return to === 'InTransit';
    case 'InTransit':
      return to === 'AtCheckpoint' || to === 'Delivered';
    case 'AtCheckpoint':
      return to === 'InTransit' || to === 'Delivered';
    case 'Disputed':
      return to === 'Delivered';
    default:
      return false;
  }
}

/** @throws {AppError} 409 `ERR_CHAIN_INVALID_STATUS` when the contract would reject the move. */
export function assertValidChainTransition(from: ShipmentStatusName, to: ShipmentStatusName): void {
  if (!isValidChainTransition(from, to)) {
    throw new AppError(
      409,
      `Chain contract error: InvalidStatus (${from} -> ${to})`,
      ErrorCodes.CHAIN_INVALID_STATUS,
      { from, to, function: 'update_status' }
    );
  }
}
