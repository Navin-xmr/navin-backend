/**
 * #1004 — backfill the Mongo shipmentId ↔ on-chain u64 mapping for shipments the
 * outbox already anchored before the mapping existed.
 *
 *   npm run backfill:chain-ids           # report only (default): writes nothing
 *   npm run backfill:chain-ids -- --apply
 *
 * Idempotent: shipments that already have a mapping are skipped, and anchor
 * metadata is only written to mappings that have none.
 */
import '../loadEnv.js';
import { pathToFileURL } from 'node:url';
import { config } from '../config/index.js';
import { connectMongo, disconnectMongo } from '../infra/mongo/connection.js';
import { logger } from '../shared/logger/logger.js';
import { Shipment } from '../modules/shipments/shipments.model.js';
import { chainShipmentMappingRepository } from '../modules/shipments/chainShipmentMapping.repo.js';
import type { ChainNetwork } from '../modules/shipments/chainShipmentMapping.model.js';

export interface BackfillSummary {
  mode: 'report' | 'apply';
  network: ChainNetwork;
  /** Anchored shipments inspected. */
  scanned: number;
  /** Already mapped, nothing to do. */
  alreadyMapped: number;
  /** Would be (report) or were (apply) mapped. */
  toMap: number;
  failed: number;
  /** Mongo ids of shipments in `toMap`, for review before `--apply`. */
  shipmentIds: string[];
}

export async function backfillShipmentChainIds(options: {
  apply: boolean;
  network?: ChainNetwork;
  batchSize?: number;
}): Promise<BackfillSummary> {
  const network = options.network ?? config.stellarNetwork;
  const summary: BackfillSummary = {
    mode: options.apply ? 'apply' : 'report',
    network,
    scanned: 0,
    alreadyMapped: 0,
    toMap: 0,
    failed: 0,
    shipmentIds: [],
  };

  const anchored = Shipment.find({ 'chainOutbox.status': 'anchored' })
    .select({ _id: 1, chainOutbox: 1 })
    .sort({ _id: 1 })
    .lean()
    .cursor({ batchSize: options.batchSize ?? 100 });

  for await (const shipment of anchored) {
    summary.scanned += 1;
    const lookup = { shipmentId: shipment._id.toString(), network };
    try {
      const existing = await chainShipmentMappingRepository.read(lookup);
      if (existing?.txHash) {
        summary.alreadyMapped += 1;
        continue;
      }
      summary.toMap += 1;
      summary.shipmentIds.push(lookup.shipmentId);
      if (!options.apply) continue;

      await chainShipmentMappingRepository.allocate(lookup);
      const outbox = shipment.chainOutbox;
      if (outbox?.txHash && outbox.ledger !== undefined) {
        await chainShipmentMappingRepository.recordAnchor(lookup, {
          contractId: config.escrowContractId,
          txHash: outbox.txHash,
          ledger: outbox.ledger,
        });
      }
    } catch (err) {
      summary.failed += 1;
      logger.error({ err, shipmentId: lookup.shipmentId }, 'Chain id backfill failed for shipment');
    }
  }
  return summary;
}

async function run(): Promise<void> {
  await connectMongo(config.mongoUri);
  try {
    const summary = await backfillShipmentChainIds({ apply: process.argv.includes('--apply') });
    logger.info(summary, 'Shipment chain id backfill complete');
    if (summary.failed > 0) process.exitCode = 1;
  } finally {
    await disconnectMongo();
  }
}

const isDirectRun =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  run().catch(err => {
    logger.error({ err }, 'Shipment chain id backfill failed');
    process.exitCode = 1;
  });
}
