/**
 * #997 — create_shipment outbox worker.
 *
 * Submits pending create_shipment outbox rows with bounded retries and
 * idempotency. Outbox state lives on the shipment document itself, so the DB
 * row and its enqueue are committed atomically (no orphan states). Claiming a
 * row is a compare-and-set on `pending_chain`, so only one worker submits it.
 */
import { pathToFileURL } from 'node:url';
import '../loadEnv.js';
import { Shipment } from '../modules/shipments/shipments.model.js';
import { getChainAdapter, getChainActorAddress } from '../services/chain/factory.js';
import { generateDataHash } from '../shared/utils/crypto.js';
import { logger } from '../shared/logger/logger.js';
import { connectMongo, disconnectMongo } from '../infra/mongo/connection.js';
import { config } from '../config/index.js';
import { chainShipmentMappingRepository } from '../modules/shipments/chainShipmentMapping.repo.js';

const MAX_ATTEMPTS = 5;
const BACKOFF_MS = 2000;
const PROCESSING_LEASE_MS = 5 * 60 * 1000;

/** Delay before a failed submission may be retried. Exported for unit tests. */
export function retryDelayMs(attempts: number, base = BACKOFF_MS): number {
  return base * 2 ** Math.max(0, attempts - 1);
}

/**
 * One worker pass. Returns the number of rows claimed (successful or failed).
 * A chain failure never deletes the row: it is retried with exponential backoff
 * until MAX_ATTEMPTS, then left in `failed` for inspection/replay.
 */
export async function processCreateShipmentOutbox(batchSize = 10): Promise<number> {
  const now = new Date();
  await Shipment.updateMany(
    {
      'chainOutbox.status': 'processing',
      $or: [
        { 'chainOutbox.processingAt': { $lte: new Date(now.getTime() - PROCESSING_LEASE_MS) } },
        { 'chainOutbox.processingAt': { $exists: false } },
      ],
    },
    {
      $set: { 'chainOutbox.status': 'pending_chain', 'chainOutbox.availableAt': now },
      $unset: { 'chainOutbox.processingAt': 1 },
    }
  );
  const candidates = await Shipment.find({
    'chainOutbox.status': 'pending_chain',
    'chainOutbox.availableAt': { $lte: now },
  })
    .limit(batchSize)
    .lean();

  let claimed = 0;
  for (const shipment of candidates) {
    const outbox = shipment.chainOutbox;
    if (!outbox) continue;

    const processingAt = new Date();
    const claim = await Shipment.updateOne(
      {
        _id: shipment._id,
        'chainOutbox.status': 'pending_chain',
        'chainOutbox.idempotencyKey': outbox.idempotencyKey,
      },
      {
        $set: {
          'chainOutbox.status': 'processing',
          'chainOutbox.processingAt': processingAt,
        },
      }
    );
    if (claim.matchedCount !== 1) continue; // another worker claimed it
    claimed += 1;

    try {
      const receipt = await getChainAdapter().anchorEvent({
        shipment_id: shipment._id.toString(),
        data_hash: generateDataHash({
          shipmentId: shipment._id.toString(),
          trackingNumber: shipment.trackingNumber,
          origin: shipment.origin,
          destination: shipment.destination,
          idempotencyKey: outbox.idempotencyKey,
        }),
        actor: getChainActorAddress(),
      });

      await Shipment.updateOne(
        {
          _id: shipment._id,
          'chainOutbox.idempotencyKey': outbox.idempotencyKey,
          'chainOutbox.processingAt': processingAt,
        },
        {
          $set: {
            'chainOutbox.status': 'anchored',
            'chainOutbox.txHash': receipt.txHash,
            'chainOutbox.ledger': receipt.ledger,
            stellarTxHash: receipt.txHash,
          },
          $unset: { 'chainOutbox.processingAt': 1 },
        }
      );

      // #1002: persist the on-chain id + anchoring metadata. The shipment is
      // already anchored, so a mapping failure must not trigger a re-anchor.
      try {
        const lookup = { shipmentId: shipment._id.toString(), network: config.stellarNetwork };
        await chainShipmentMappingRepository.allocate(lookup);
        await chainShipmentMappingRepository.recordAnchor(lookup, {
          contractId: config.escrowContractId,
          txHash: receipt.txHash,
          ledger: receipt.ledger,
        });
      } catch (mappingErr) {
        logger.error(
          { err: mappingErr, shipmentId: shipment._id.toString() },
          'Failed to persist on-chain shipment id mapping'
        );
      }
    } catch (err) {
      const attempts = outbox.attempts + 1;
      const exhausted = attempts >= MAX_ATTEMPTS;
      const message = err instanceof Error ? err.message : String(err);
      logger.warn(
        {
          err,
          shipmentId: shipment._id.toString(),
          attempts,
          idempotencyKey: outbox.idempotencyKey,
        },
        'create_shipment outbox submission failed'
      );
      await Shipment.updateOne(
        {
          _id: shipment._id,
          'chainOutbox.idempotencyKey': outbox.idempotencyKey,
          'chainOutbox.processingAt': processingAt,
        },
        {
          $set: {
            'chainOutbox.status': exhausted ? 'failed' : 'pending_chain',
            'chainOutbox.attempts': attempts,
            'chainOutbox.lastError': message,
            'chainOutbox.availableAt': new Date(Date.now() + retryDelayMs(attempts)),
          },
          $unset: { 'chainOutbox.processingAt': 1 },
        }
      );
    }
  }
  return claimed;
}

/** Long-running worker; stop waits for an active pass before returning. */
export function startChainOutboxWorker(intervalMs = 5000): () => Promise<void> {
  let stopping = false;
  let activePass: Promise<void> | undefined;
  const tick = async () => {
    if (stopping || activePass) return;
    activePass = (async () => {
      try {
        await processCreateShipmentOutbox();
      } catch (err) {
        logger.error({ err }, 'create_shipment outbox worker pass failed');
      }
    })();
    try {
      await activePass;
    } finally {
      activePass = undefined;
    }
  };
  void tick();
  const timer = setInterval(() => void tick(), intervalMs);
  return async () => {
    stopping = true;
    clearInterval(timer);
    await activePass;
  };
}

async function runStandalone(): Promise<void> {
  await connectMongo(config.mongoUri);
  const stop = startChainOutboxWorker();
  logger.info('create_shipment outbox worker started');

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'create_shipment outbox worker shutting down');
    await stop();
    await disconnectMongo();
  };
  process.once('SIGTERM', () => {
    void shutdown('SIGTERM').catch(err => {
      logger.error({ err }, 'create_shipment outbox worker shutdown failed');
      process.exitCode = 1;
    });
  });
  process.once('SIGINT', () => {
    void shutdown('SIGINT').catch(err => {
      logger.error({ err }, 'create_shipment outbox worker shutdown failed');
      process.exitCode = 1;
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runStandalone().catch(error => {
    logger.error({ err: error }, 'Failed to start create_shipment outbox worker');
    process.exitCode = 1;
  });
}
