import { config } from '../../config/index.js';
import { logger } from '../../shared/logger/logger.js';
import { chainShipmentMappingRepository } from './chainShipmentMapping.repo.js';

/**
 * `chain` block of a shipment response (#1002). Lets clients verify a shipment
 * on-chain: the `u64` id, the contract it lives in, and the anchoring transaction.
 */
export interface ShipmentChainBlock {
  /** Contract `u64` shipment id, canonical decimal string. */
  shipmentId: string;
  /** Contract the shipment was anchored on. */
  contractId?: string;
  /** Hash of the anchoring transaction. */
  txHash: string;
  /** Ledger sequence of the anchoring transaction. */
  ledger: number;
}

/**
 * Builds the `chain` block for a shipment, or `undefined` while it is still
 * pending (no mapping yet, or the anchoring transaction is not confirmed). A
 * lookup failure also yields `undefined`: chain metadata is additive and must
 * never fail a shipment read.
 */
export async function buildShipmentChainBlock(
  shipmentId: string
): Promise<ShipmentChainBlock | undefined> {
  try {
    const mapping = await chainShipmentMappingRepository.read({
      shipmentId,
      network: config.stellarNetwork,
    });
    if (!mapping || !mapping.txHash || mapping.ledger === undefined) return undefined;

    const contractId = mapping.contractId ?? config.escrowContractId;
    return {
      shipmentId: mapping.chainShipmentId,
      ...(contractId ? { contractId } : {}),
      txHash: mapping.txHash,
      ledger: mapping.ledger,
    };
  } catch (err) {
    logger.warn({ err, shipmentId }, 'Could not resolve chain block for shipment');
    return undefined;
  }
}
