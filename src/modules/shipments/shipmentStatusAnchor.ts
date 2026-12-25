import { config } from '../../config/index.js';
import { getChainActorAddress, getChainAdapter } from '../../services/chain/factory.js';
import type { ShipmentStatusName } from '../../shared/types/chain.js';
import { buildCanonicalShipmentPayload, generateDataHash } from '../../shared/utils/crypto.js';
import type { ShipmentStatus } from '../../shared/types/shipment.js';
import { logger } from '../../shared/logger/logger.js';
import { chainShipmentMappingRepository } from './chainShipmentMapping.repo.js';
import {
  CHAIN_STATUS_BY_SHIPMENT_STATUS,
  assertValidChainTransition,
} from './shipmentChainStatus.js';

export interface AnchorShipmentStatusInput {
  shipmentId: string;
  status: ShipmentStatus;
  previousStatus: ShipmentStatus;
  /** Last status confirmed on-chain; unset means the contract still holds `Created`. */
  chainStatus?: string;
  actor?: string;
}

export interface AnchoredShipmentStatus {
  chainStatus: ShipmentStatusName;
  txHash: string;
  ledger: number;
}

/**
 * Anchors a status change with `update_status` and a canonical `data_hash` (#1007).
 *
 * Returns `null` when nothing is submitted: the backend status has no on-chain
 * equivalent, or the shipment has no on-chain id yet (create still pending).
 * Throws — leaving the caller's DB untouched — when the local transition check
 * or the contract rejects the move; contract errors keep their `ERR_CHAIN_*`
 * code (`InvalidStatus` → 409, `RateLimitExceeded` → 429).
 */
export async function anchorShipmentStatus(
  input: AnchorShipmentStatusInput
): Promise<AnchoredShipmentStatus | null> {
  const target = CHAIN_STATUS_BY_SHIPMENT_STATUS[input.status];
  if (!target) return null;

  const mapping = await chainShipmentMappingRepository.read({
    shipmentId: input.shipmentId,
    network: config.stellarNetwork,
  });
  if (!mapping) {
    logger.info(
      { shipmentId: input.shipmentId, status: input.status },
      'Shipment has no on-chain id yet; status change is not anchored'
    );
    return null;
  }

  const current = (input.chainStatus ?? 'Created') as ShipmentStatusName;
  if (current === target) return null;
  assertValidChainTransition(current, target);

  const dataHash = generateDataHash(
    buildCanonicalShipmentPayload({
      shipmentId: input.shipmentId,
      event: input.status,
      actor: input.actor,
      timestamp: new Date(),
      metadata: { previousStatus: input.previousStatus, chainShipmentId: mapping.chainShipmentId },
    })
  );

  const receipt = await getChainAdapter().updateStatus({
    caller: getChainActorAddress(),
    shipment_id: mapping.chainShipmentId,
    new_status: target,
    data_hash: dataHash,
  });

  return { chainStatus: target, txHash: receipt.txHash, ledger: receipt.ledger };
}
