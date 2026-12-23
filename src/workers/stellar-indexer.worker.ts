import '../loadEnv.js';
import { pathToFileURL } from 'node:url';
import { Worker, Queue, type Job } from 'bullmq';
import mongoose, { Schema } from 'mongoose';
import type { ClientSession } from 'mongoose';
import { connectMongo } from '../infra/mongo/connection.js';
import { config } from '../config/index.js';
import { getBullMQConnection } from '../infra/redis/connection.js';
import { LedgerBlock } from '../modules/ledger/ledger.model.js';
import { PaymentModel, PaymentStatus } from '../modules/payments/payments.model.js';
import { reconcileEscrowRefundService } from '../modules/payments/payments.service.js';
import { ChainShipmentMapping } from '../modules/shipments/chainShipmentMapping.model.js';
import { resolveShipmentCreatedMapping } from '../modules/shipments/chainShipmentMapping.js';
import { Shipment } from '../modules/shipments/shipments.model.js';
import { Telemetry, TelemetryAnchorStatus } from '../modules/telemetry/telemetry.model.js';
import { emitPaymentStatusChange } from '../infra/socket/io.js';
import { MilestoneEvent } from '../shared/types/shipment.js';
import { CHAIN_EVENT_NAMES, CHAIN_SPEC_VERSION } from '../shared/types/chain.js';
import type { ChainAdapter } from '../services/chain/types.js';
import { getChainAdapter } from '../services/chain/factory.js';
import { isChainEventDecodeFailure, parseChainEvent } from '../shared/types/chain.js';
import type {
  ChainEvent,
  ChainEventDecodeFailure,
  ShipmentCreatedEvent,
} from '../shared/types/chain.js';
import { confirmAnchoredTelemetry } from '../modules/telemetry/telemetry.confirmation.js';
import {
  isDeliveryEventRecorded,
  recordDeliveryEvent,
} from '../modules/shipments/shipmentDelivery.service.js';
import {
  observeConfirmationLag,
  recordIndexerCursorEvent,
  recordIndexerPoll,
  recordContractVersion,
} from '../infra/metrics/chainMetrics.js';
import { startMetricsServer } from '../infra/metrics/metricsServer.js';
import { logger } from '../shared/logger/logger.js';
import { enqueueChainWebhookEvent } from '../modules/webhooks/chainWebhook.service.js';
import { pushAlertJob } from '../infra/redis/queue.js';
import { IndexerDeadLetterModel } from './indexer-dead-letter.model.js';

export const STELLAR_INDEXER_QUEUE = 'stellar_indexer_queue';
export const STELLAR_INDEXER_JOB = 'poll_stellar_transactions';

const IndexerStateSchema = new Schema(
  {
    key: { type: String, required: true, unique: true },
    cursor: { type: String, required: true },
    /** #1044 — ledger close time of the event `cursor` points at; drives cursor-age metrics. */
    cursorEventAt: { type: Date },
    /** Secondary ledger bound for the primary event-id cursor. */
    cursorLedger: { type: Number },
  },
  { timestamps: true }
);

export interface IndexerStateDocument {
  key: string;
  cursor: string;
  cursorEventAt?: Date;
  cursorLedger?: number;
}

/** Builds the network/contract-scoped key used by the durable cursor state. */
export function buildIndexerCursorKey(network: 'testnet' | 'public', contractId: string): string {
  return `stellar_indexer:${network}:${contractId}`;
}

export const IndexerStateModel =
  mongoose.models.IndexerState ||
  mongoose.model<IndexerStateDocument>('IndexerState', IndexerStateSchema);

/** Returns the primary event-id cursor for a scoped indexer state key. */
export async function getStoredCursor(key = 'stellar_indexer'): Promise<string | undefined> {
  if (mongoose.connection.readyState !== 1) {
    return undefined;
  }
  const doc = await IndexerStateModel.findOne({ key }).lean<{ key: string; cursor: string }>();
  return doc?.cursor;
}

/** Returns the primary event-id cursor and its secondary ledger bound. */
export async function getStoredCursorState(
  key = 'stellar_indexer'
): Promise<{ cursor: string; ledger?: number } | undefined> {
  if (mongoose.connection.readyState !== 1) return undefined;
  const doc = await IndexerStateModel.findOne({ key }).lean<{
    cursor: string;
    cursorLedger?: number;
  }>();
  return doc ? { cursor: doc.cursor, ledger: doc.cursorLedger } : undefined;
}

/** Persists a primary event-id cursor plus optional timestamp and ledger bound. */
export async function saveStoredCursor(
  cursor: string,
  key = 'stellar_indexer',
  eventAt?: Date,
  ledger?: number
): Promise<void> {
  if (mongoose.connection.readyState !== 1) {
    return;
  }
  await IndexerStateModel.updateOne(
    { key },
    {
      $set: {
        cursor,
        ...(eventAt && { cursorEventAt: eventAt }),
        ...(ledger !== undefined && { cursorLedger: ledger }),
      },
    },
    { upsert: true }
  );
}

/**
 * Persist a standard event row and its cursor in one MongoDB transaction when
 * the configured Mongo deployment supports transactions. Standalone deployments
 * fall back to the existing row-upsert then cursor-write sequence.
 */
async function persistEventAndCursor(
  eventWrite: (session?: ClientSession) => Promise<unknown>,
  cursor: string,
  cursorKey: string,
  eventAt: Date,
  ledger: number
): Promise<unknown> {
  if (mongoose.connection.readyState !== 1) {
    const eventResult = await eventWrite();
    await saveStoredCursor(cursor, cursorKey, eventAt, ledger);
    return eventResult;
  }

  const mongoOptions = mongoose.connection.getClient().options as { replicaSet?: string };
  if (!mongoOptions.replicaSet) {
    const eventResult = await eventWrite();
    await saveStoredCursor(cursor, cursorKey, eventAt, ledger);
    return eventResult;
  }

  const session = await mongoose.startSession();
  try {
    let eventResult: unknown;
    await session.withTransaction(async () => {
      eventResult = await eventWrite(session);
      await IndexerStateModel.updateOne(
        { key: cursorKey },
        { $set: { cursor, cursorEventAt: eventAt, cursorLedger: ledger } },
        { upsert: true, session }
      );
    });
    return eventResult;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!message.includes('Transaction numbers are only allowed')) throw error;
    logger.warn(
      { cursorKey, error: message },
      'MongoDB transactions unavailable; persisted event and cursor separately'
    );
    const eventResult = await eventWrite();
    await saveStoredCursor(cursor, cursorKey, eventAt, ledger);
    return eventResult;
  } finally {
    await session.endSession();
  }
}

/** #1044 — restores cursor-age after a restart from the persisted event time. */
export async function seedCursorAgeMetric(key = 'stellar_indexer'): Promise<void> {
  try {
    const doc = await IndexerStateModel.findOne({ key }).lean<{ cursorEventAt?: Date }>();
    recordIndexerCursorEvent(doc?.cursorEventAt);
  } catch {
    // Metrics only — never fail the indexer.
  }
}

/** #1058 — ledger confirmation threshold for the configured network. */
export function confirmationThreshold(): number {
  return config.chainConfirmations[config.stellarNetwork];
}

/**
 * #P15-02 — validates observed contract version against backend CHAIN_SPEC_VERSION.
 * When a mismatch is observed, logs an alert and triggers metrics alerting.
 */
export function checkAndAlertContractVersion(
  observedVersion: string,
  context: Record<string, unknown> = {}
): boolean {
  const isMatch = observedVersion === CHAIN_SPEC_VERSION;
  recordContractVersion(observedVersion, CHAIN_SPEC_VERSION);
  if (!isMatch) {
    logger.error(
      { observedVersion, expectedVersion: CHAIN_SPEC_VERSION, ...context },
      'ALERT: Contract version mismatch detected on chain'
    );
  }
  return isMatch;
}

/**
 * Idempotently advance `confirmations`/`verified` for every anchored event class
 * (shipment anchors, status updates, milestones and escrow). Re-running at a
 * higher head only moves rows forward; confirmed rows are never downgraded.
 */
export async function reverifyAnchoredBlocks(
  adapter: ChainAdapter,
  threshold: number = confirmationThreshold()
): Promise<number> {
  let reverified = 0;
  type PendingBlock = {
    _id: string;
    ledger: number;
    confirmations?: number;
    metadata?: { eventName?: string; ledgerClosedAt?: string };
  };
  let pending: PendingBlock[];
  try {
    pending = await LedgerBlock.find({ verified: { $ne: true } }).lean<PendingBlock[]>();
  } catch {
    // Graceful fallback for un-connected DB in isolated unit tests
    return 0;
  }

  for (const block of pending) {
    const confirmations = await adapter.getConfirmationCount(block.ledger);
    const verified = confirmations >= threshold;
    if (confirmations < (block.confirmations ?? 0)) continue;
    if (!verified && confirmations === (block.confirmations ?? 0)) continue;
    await LedgerBlock.updateOne({ _id: block._id }, { $set: { confirmations, verified } });
    if (verified) {
      reverified += 1;
      // #1044 — lag from the chain event time to the moment verification succeeded.
      observeConfirmationLag(block.metadata?.eventName ?? '', block.metadata?.ledgerClosedAt);
    }
  }
  return reverified;
}

export interface IndexOptions {
  /** #1063 — report what would change without writing anything. */
  dryRun?: boolean;
  /** #1063 — advance the live indexer cursor. Replays set this to false. Default true. */
  persistCursor?: boolean;
  /** Cursor scope. Defaults to the configured network and escrow contract. */
  cursorScope?: {
    network: 'testnet' | 'public';
    contractId: string;
  };
}

export interface IndexerSummary {
  processed: number;
  /** In dry-run mode: rows that would be inserted. */
  upserted: number;
  /** #1063 — dry-run only: rows that already exist and would be refreshed. */
  existing?: number;
  lastCursor?: string;
  /** #1058 — rows promoted to verified by the reconciliation pass. */
  reverified?: number;
}

interface ConfirmablePayment {
  _id: { toString(): string };
  shipmentId: { toString(): string };
  status: PaymentStatus;
  amount: number;
  stellarTxHash: string;
  stellarTxLedger: number;
}

interface ConfirmableTelemetry {
  _id: { toString(): string };
  stellarTxHash: string;
  stellarTxLedger: number;
}

function emitConfirmedSettlement(payment: ConfirmablePayment): void {
  emitPaymentStatusChange(payment.shipmentId.toString(), {
    paymentId: payment._id.toString(),
    shipmentId: payment.shipmentId.toString(),
    oldStatus: payment.status,
    newStatus: payment.status,
    amount: payment.amount,
    txHash: payment.stellarTxHash,
    timestamp: new Date().toISOString(),
  });
}

async function recordTelemetryConfirmation(
  adapter: ChainAdapter,
  stellarTxHash: string,
  ledger: number
): Promise<void> {
  const confirmations = await adapter.getConfirmationCount(ledger);
  const confirmationMetadata = {
    ledger,
    confirmations,
    verified: confirmations >= confirmationThreshold(),
    indexedAt: new Date().toISOString(),
  };
  const filter = {
    stellarTxHash,
    anchorStatus: TelemetryAnchorStatus.ANCHORED,
  };

  if (confirmations < confirmationThreshold()) {
    await Telemetry.updateOne(filter, {
      $set: { stellarTxLedger: ledger, confirmationMetadata },
    });
    return;
  }

  const verified = await Telemetry.findOneAndUpdate(
    filter,
    {
      $set: {
        stellarTxLedger: ledger,
        confirmationMetadata,
        anchorStatus: TelemetryAnchorStatus.VERIFIED,
        verified: true,
      },
    },
    { new: true }
  ).lean<{ _id: { toString(): string } }>();

  if (verified) {
    logger.info(
      { telemetryId: verified._id.toString(), confirmations },
      'Telemetry anchor verified on Stellar'
    );
  }
}

async function recordPaymentConfirmation(
  adapter: ChainAdapter,
  stellarTxHash: string,
  ledger: number
): Promise<void> {
  const confirmations = await adapter.getConfirmationCount(ledger);
  const payment = await PaymentModel.findOneAndUpdate(
    {
      stellarTxHash,
      status: PaymentStatus.RELEASED,
      $or: [
        { confirmations: { $lt: confirmationThreshold() } },
        { confirmations: { $exists: false } },
      ],
    },
    { $set: { stellarTxLedger: ledger, confirmations } },
    { new: true }
  ).lean<ConfirmablePayment>();

  if (confirmations >= confirmationThreshold() && payment) {
    emitConfirmedSettlement(payment);
  }
}

/**
 * #1036 — mirrors a `dispute_resolved` event's outcome into the Payment
 * projection: `resolved` releases the frozen escrow, `rejected` unfreezes it
 * back to Escrowed. The outcome always comes from here, never a service call.
 */
async function applyDisputeResolution(shipmentId: string, outcome: string): Promise<void> {
  if (!mongoose.isValidObjectId(shipmentId)) return;

  const nextStatus =
    outcome === 'ReleaseToCarrier' || outcome === 'resolved'
      ? PaymentStatus.RELEASED
      : outcome === 'RefundToCompany' || outcome === 'PartialRefund'
        ? PaymentStatus.REFUNDED
        : PaymentStatus.ESCROWED;
  await PaymentModel.updateOne(
    { shipmentId: new mongoose.Types.ObjectId(shipmentId), status: PaymentStatus.DISPUTED },
    {
      $set: {
        status: nextStatus,
        escrowFrozen: false,
        'escrowRelease.disputeOutcome': outcome,
      },
    }
  );
}

async function updatePendingConfirmations(adapter: ChainAdapter): Promise<void> {
  const pendingPayments = await PaymentModel.find({
    status: PaymentStatus.RELEASED,
    stellarTxLedger: { $exists: true },
    $or: [
      { confirmations: { $lt: confirmationThreshold() } },
      { confirmations: { $exists: false } },
    ],
  }).lean<ConfirmablePayment[]>();

  for (const payment of pendingPayments) {
    await recordPaymentConfirmation(adapter, payment.stellarTxHash, payment.stellarTxLedger);
  }

  const pendingTelemetry = await Telemetry.find({
    anchorStatus: TelemetryAnchorStatus.ANCHORED,
    stellarTxLedger: { $exists: true },
    verified: { $ne: true },
    $or: [
      { 'confirmationMetadata.confirmations': { $lt: confirmationThreshold() } },
      { 'confirmationMetadata.confirmations': { $exists: false } },
    ],
  }).lean<ConfirmableTelemetry[]>();

  for (const telemetry of pendingTelemetry) {
    await recordTelemetryConfirmation(adapter, telemetry.stellarTxHash, telemetry.stellarTxLedger);
  }
}

/**
 * P13-08 / #1028 — idempotent chain→DB id mapping. When the outbox write has
 * not landed yet the event is quarantined (still persisted), never dropped;
 * replay resolves it without changing shipment status (status_updated owns it).
 */
async function indexShipmentCreated(event: ShipmentCreatedEvent): Promise<void> {
  const byId = mongoose.isValidObjectId(event.topic[1]) ? { _id: event.topic[1] } : null;
  const shipment = await Shipment.findOne({
    $or: [
      { stellarTokenId: event.topic[1] },
      { trackingNumber: event.topic[1] },
      ...(byId ? [byId] : []),
    ],
  }).lean<{ _id: { toString(): string } }>();

  const mapping = resolveShipmentCreatedMapping(
    event,
    shipment ? { id: shipment._id.toString() } : null
  );

  await ChainShipmentMapping.updateOne(
    { chainShipmentId: mapping.chainShipmentId },
    {
      $setOnInsert: {
        chainShipmentId: mapping.chainShipmentId,
        sender: mapping.sender,
        receiver: mapping.receiver,
        dataHash: mapping.dataHash,
        txHash: event.tx_hash,
        ledger: event.ledger,
        status: 'QUARANTINED',
      },
      $set: mapping.shipmentId
        ? { shipmentId: new mongoose.Types.ObjectId(mapping.shipmentId), status: 'MAPPED' }
        : {},
    },
    { upsert: true }
  );

  if (shipment) {
    await Shipment.updateOne(
      { _id: shipment._id.toString() },
      { $set: { chainDataHash: mapping.dataHash } }
    );
  }
}

async function indexChainEvent(adapter: ChainAdapter, event: ChainEvent): Promise<boolean> {
  let milestoneEvent: MilestoneEvent;
  let shipmentId: string;
  let dataHash: string | undefined;
  const metadata: Record<string, unknown> = {
    blockNumber: event.ledger,
    ledger: event.ledger,
    contractId: event.contract_id,
    eventId: event.id,
    indexedAt: new Date().toISOString(),
  };

  if (event.name === CHAIN_EVENT_NAMES.ANCHOR) {
    milestoneEvent = MilestoneEvent.IN_TRANSIT;
    shipmentId = event.topic[1];
    dataHash = event.data[0];
    metadata.dataHash = dataHash;
  } else if (event.name === CHAIN_EVENT_NAMES.ESCROW_INIT) {
    milestoneEvent = MilestoneEvent.SETTLEMENT_INITIATED;
    shipmentId = event.data[0];
    metadata.paymentId = event.topic[1];
    metadata.payer = event.data[1];
    metadata.payee = event.data[2];
    metadata.token = event.data[3];
    metadata.amount = event.data[4];
  } else if (event.name === CHAIN_EVENT_NAMES.ESCROW_RELEASE) {
    milestoneEvent = MilestoneEvent.SETTLEMENT_COMPLETED;
    shipmentId = event.topic[1];
    metadata.paymentId = event.topic[1];
    metadata.proofHash = event.data[0];
    metadata.payee = event.data[1];
    metadata.amount = event.data[2];
  } else if (event.name === CHAIN_EVENT_NAMES.SHIPMENT_CREATED) {
    milestoneEvent = MilestoneEvent.CREATED;
    shipmentId = event.topic[1];
    dataHash = event.data[2];
    metadata.dataHash = dataHash;
    metadata.sender = event.data[0];
    metadata.receiver = event.data[1];
  } else if (event.name === CHAIN_EVENT_NAMES.ESCROW_REFUND) {
    milestoneEvent = MilestoneEvent.SETTLEMENT_COMPLETED;
    shipmentId = event.topic[1];
    metadata.amount = event.data[0];
    metadata.caller = event.data[1];
  } else if (event.name === CHAIN_EVENT_NAMES.DISPUTE_RAISED) {
    milestoneEvent = MilestoneEvent.DISPUTED;
    shipmentId = event.data[0];
    metadata.disputeState = 'OPEN';
    metadata.reasonHash = event.data[2];
    metadata.raisedBy = event.data[1];
  } else if (event.name === CHAIN_EVENT_NAMES.DISPUTE_RESOLVED) {
    milestoneEvent = MilestoneEvent.RESOLVED;
    shipmentId = event.data[0];
    metadata.disputeState = 'CLOSED';
    metadata.resolution = event.data[1];
    metadata.reasonHash = event.data[2];
    metadata.resolvedBy = event.data[3];
    metadata.escrowFrozen = false;
  } else if (event.name === CHAIN_EVENT_NAMES.ESCROW_FROZEN) {
    milestoneEvent = MilestoneEvent.ESCROW_FROZEN;
    shipmentId = event.data[0];
    metadata.escrowFrozen = true;
    metadata.escrowFreezeReason = event.data[1];
    metadata.frozenBy = event.data[2];
    metadata.frozenAt = event.data[3];
  } else {
    return false;
  }

  const result = await LedgerBlock.updateOne(
    { transactionHash: event.tx_hash },
    {
      $setOnInsert: {
        shipmentId,
        milestoneEvent,
        transactionHash: event.tx_hash,
        actor: 'stellar-indexer',
      },
      // Keep dataHash only in $set so re-indexing can backfill existing rows.
      $set: {
        milestoneEvent,
        metadata,
        ...(dataHash !== undefined && { dataHash }),
      },
    },
    { upsert: true }
  );

  if (event.name === CHAIN_EVENT_NAMES.ANCHOR) {
    await recordTelemetryConfirmation(adapter, event.tx_hash, event.ledger);
  } else if (event.name === CHAIN_EVENT_NAMES.ESCROW_RELEASE) {
    await recordPaymentConfirmation(adapter, event.tx_hash, event.ledger);
  } else if (event.name === CHAIN_EVENT_NAMES.ESCROW_REFUND) {
    // P14-08 — status becomes REFUNDED only here, from the chain truth.
    try {
      await reconcileEscrowRefundService({
        shipmentId: event.topic[1],
        amount: event.data[0],
        txHash: event.tx_hash,
      });
    } catch (err) {
      logger.error({ err, txHash: event.tx_hash }, 'Failed to reconcile escrow refund');
    }
  } else if (event.name === CHAIN_EVENT_NAMES.SHIPMENT_CREATED) {
    await indexShipmentCreated(event);
  }

  return Boolean((result as { upsertedCount?: number }).upsertedCount);
}

async function persistMalformedEvent(event: ChainEventDecodeFailure): Promise<void> {
  await IndexerDeadLetterModel.create({
    cursor: event.cursor,
    contractId: event.contract_id,
    rawPayload: event.raw_payload,
    candidatePayload: event.candidate_payload,
    error: event.error,
    status: 'pending',
  });

  logger.error(
    { cursor: event.cursor, contractId: event.contract_id, error: event.error },
    'Malformed Stellar event stored in indexer dead-letter queue'
  );

  try {
    await pushAlertJob({
      type: 'INDEXER_MALFORMED_EVENT',
      message: `Malformed Stellar event: ${event.error}`,
      cursor: event.cursor,
      contractId: event.contract_id,
    });
  } catch (err) {
    logger.error(
      { err, cursor: event.cursor, contractId: event.contract_id },
      'Failed to enqueue malformed Stellar event alert'
    );
  }
}

/**
 * Event-driven indexer pipeline consuming spec events from ChainAdapter.streamEvents().
 * Zero string-inference or memo-guessing. Persists event cursor across restarts.
 */
export async function indexStellarTransactions(
  adapter: ChainAdapter = getChainAdapter(),
  initialCursor?: string,
  options: IndexOptions = {}
): Promise<IndexerSummary> {
  const { dryRun = false, persistCursor = true } = options;
  const cursorScope = options.cursorScope ?? {
    network: config.stellarNetwork,
    contractId: config.escrowContractId ?? 'unknown',
  };
  const cursorKey = buildIndexerCursorKey(cursorScope.network, cursorScope.contractId);
  const storedCursor = initialCursor
    ? { cursor: initialCursor }
    : await getStoredCursorState(cursorKey);
  let cursor = storedCursor?.cursor;
  let processed = 0;
  let upserted = 0;
  let existing = 0;

  const streamCursor =
    cursor && storedCursor?.ledger !== undefined
      ? { id: cursor, ledger: storedCursor.ledger }
      : cursor;
  const stream = adapter.streamEventsWithFailures
    ? adapter.streamEventsWithFailures(streamCursor)
    : adapter.streamEvents(streamCursor);

  for await (const event of stream) {
    processed += 1;
    if (isChainEventDecodeFailure(event)) {
      await persistMalformedEvent(event);
      if (event.cursor) {
        cursor = event.cursor;
        if (persistCursor) await saveStoredCursor(cursor, cursorKey);
      }
      continue;
    }

    cursor = event.id;

    // #1043 — delivery events fold into a per-shipment ShipmentDelivery record (idempotent by
    // event id). They bypass LedgerBlock: both topics share one tx hash, which keys LedgerBlock.
    if (
      event.name === CHAIN_EVENT_NAMES.DELIVERY_SUCCESS ||
      event.name === CHAIN_EVENT_NAMES.DELIVERY_CONFIRMED
    ) {
      if (dryRun) {
        if (await isDeliveryEventRecorded(event)) existing += 1;
        else upserted += 1;
        continue;
      }
      if ((await recordDeliveryEvent(event)) !== 'duplicate') upserted += 1;
      if (cursor && persistCursor)
        await saveStoredCursor(cursor, cursorKey, undefined, event.ledger);
      continue;
    }

    // #1058 — confirmation depth is tracked for every event class, not just payments.
    const confirmations = await adapter.getConfirmationCount(event.ledger);
    const verified = confirmations >= confirmationThreshold();

    let milestoneEvent: MilestoneEvent;
    let shipmentId: string;
    /** Anchor-only; promoted to the top-level indexed `LedgerBlock.dataHash` field. */
    let dataHash: string | undefined;
    const metadata: Record<string, unknown> = {
      blockNumber: event.ledger,
      ledger: event.ledger,
      contractId: event.contract_id,
      eventId: event.id,
      eventName: event.name,
      ledgerClosedAt: event.ledger_closed_at,
      schemaVersion: event.schema_version,
      eventCounter: event.event_counter,
      idempotencyKey: event.idempotency_key,
      indexedAt: new Date().toISOString(),
    };

    const rawEvent = event as { name?: string; data?: unknown[]; tx_hash?: string };
    if (
      rawEvent.name === 'contract_upgraded' ||
      rawEvent.name === 'upgrade' ||
      rawEvent.name === 'migrated'
    ) {
      const version =
        typeof rawEvent.data?.[0] === 'string'
          ? rawEvent.data[0]
          : String(rawEvent.data?.[0] ?? '');
      checkAndAlertContractVersion(version, {
        eventName: rawEvent.name,
        txHash: rawEvent.tx_hash,
      });
      continue;
    }

    if (event.name === CHAIN_EVENT_NAMES.ANCHOR) {
      milestoneEvent = MilestoneEvent.IN_TRANSIT;
      shipmentId = event.topic[1];
      dataHash = event.data[0];
      metadata.dataHash = dataHash;
    } else if (event.name === CHAIN_EVENT_NAMES.ESCROW_INIT) {
      milestoneEvent = MilestoneEvent.SETTLEMENT_INITIATED;
      shipmentId = event.data[0];
      metadata.paymentId = event.topic[1];
      metadata.payer = event.data[1];
      metadata.payee = event.data[2];
      metadata.token = event.data[3];
      metadata.amount = event.data[4];
    } else if (event.name === CHAIN_EVENT_NAMES.ESCROW_RELEASE) {
      milestoneEvent = MilestoneEvent.SETTLEMENT_COMPLETED;
      const payment = await PaymentModel.findById(event.topic[1])
        .select('shipmentId')
        .lean<{ shipmentId: { toString(): string } } | null>();
      shipmentId = payment?.shipmentId.toString() ?? event.topic[1];
      metadata.paymentId = event.topic[1];
      metadata.proofHash = event.data[0];
      metadata.payee = event.data[1];
      metadata.amount = event.data[2];
    } else if (event.name === CHAIN_EVENT_NAMES.STATUS_UPDATED) {
      milestoneEvent = MilestoneEvent.STATUS_UPDATED;
      shipmentId = event.topic[1];
      dataHash = event.data[2];
      metadata.dataHash = dataHash;
      metadata.oldStatus = event.data[0];
      metadata.newStatus = event.data[1];
    } else if (event.name === CHAIN_EVENT_NAMES.DISPUTE_RAISED) {
      // #1053 — open the dispute record. reason_hash is stored verbatim:
      // only the SHA-256 digest is on-chain, never the free-text evidence.
      milestoneEvent = MilestoneEvent.DISPUTED;
      shipmentId = event.data[0];
      metadata.disputeState = 'OPEN';
      metadata.reasonHash = event.data[2];
      metadata.raisedBy = event.data[1];
    } else if (event.name === CHAIN_EVENT_NAMES.DISPUTE_RESOLVED) {
      // #1053 — close the dispute record with the contract's own outcome.
      // `resolution` is reflected verbatim, never inferred from the status.
      milestoneEvent = MilestoneEvent.RESOLVED;
      shipmentId = event.data[0];
      metadata.disputeState = 'CLOSED';
      metadata.resolution = event.data[1];
      metadata.reasonHash = event.data[2];
      metadata.resolvedBy = event.data[3];
      // `resolve_dispute` clears the escrow balance and with it the freeze.
      metadata.escrowFrozen = false;
    } else if (event.name === CHAIN_EVENT_NAMES.ESCROW_FROZEN) {
      // #1053 — freeze state is explicit on-chain state, never inferred.
      // `raise_dispute` emits this in the SAME transaction as `dispute_raised`,
      // so the freeze is merged into that row instead of replacing it.
      const freezeMetadata: Record<string, unknown> = {
        escrowFrozen: true,
        escrowFreezeReason: event.data[1],
        frozenBy: event.data[2],
        frozenAt: event.data[3],
      };

      if (dryRun) {
        const found = await LedgerBlock.exists({ transactionHash: event.tx_hash });
        if (found) existing += 1;
        else upserted += 1;
        continue;
      }

      const merged = await LedgerBlock.updateOne(
        { transactionHash: event.tx_hash },
        {
          $set: Object.fromEntries(
            Object.entries(freezeMetadata).map(([key, value]) => [`metadata.${key}`, value])
          ),
        }
      );
      const matched = (merged as { matchedCount?: number } | undefined)?.matchedCount;
      if (matched === 0) {
        // Standalone freeze (suspension, pause, circuit breaker): no dispute
        // row exists for this transaction, so create one.
        const res = await LedgerBlock.updateOne(
          { idempotencyKey: event.idempotency_key },
          {
            $setOnInsert: {
              shipmentId: event.data[0],
              transactionHash: event.tx_hash,
              actor: 'stellar-indexer',
            },
            $set: {
              milestoneEvent: MilestoneEvent.ESCROW_FROZEN,
              metadata: { ...metadata, ...freezeMetadata },
              confirmations,
              verified,
            },
          },
          { upsert: true }
        );
        if ((res as { upsertedCount?: number } | undefined)?.upsertedCount) {
          upserted += 1;
          if (verified) observeConfirmationLag(event.name, event.ledger_closed_at);
        }
      } else {
        existing += 1;
      }

      if (cursor && persistCursor) {
        await saveStoredCursor(cursor, cursorKey, new Date(event.ledger_closed_at), event.ledger);
        recordIndexerCursorEvent(event.ledger_closed_at);
      }
      continue;
    } else if (event.name === CHAIN_EVENT_NAMES.MILESTONE) {
      const [contractShipmentId, contractStatus, hash, timestamp, reporter, checkpoint] =
        event.data;
      const shipment = await Shipment.findOne({ contractShipmentId })
        .select('_id')
        .lean<{ _id: { toString(): string } }>();
      if (!shipment) {
        logger.warn(
          { contractShipmentId, eventId: event.id },
          'Milestone event has no mapped shipment'
        );
        continue;
      }
      shipmentId = shipment._id.toString();
      const normalizedStatus = contractStatus.replace(/([a-z])([A-Z])/g, '$1_$2').toUpperCase();
      milestoneEvent = Object.values(MilestoneEvent).includes(normalizedStatus as MilestoneEvent)
        ? (normalizedStatus as MilestoneEvent)
        : MilestoneEvent.IN_TRANSIT;
      dataHash = hash;
      metadata.contractShipmentId = contractShipmentId;
      metadata.checkpoint = checkpoint;
      metadata.reporter = reporter;
      metadata.contractStatus = contractStatus;
      metadata.timestamp = timestamp;
      await Shipment.updateOne(
        { _id: shipment._id.toString(), 'milestones.chainTxHash': { $ne: event.tx_hash } },
        {
          $push: {
            milestones: {
              name: milestoneEvent,
              timestamp: new Date(timestamp * 1000),
              walletAddress: reporter,
              chainTxHash: event.tx_hash,
              chainLedger: event.ledger,
              description: checkpoint,
            },
          },
        }
      );
    } else {
      continue;
    }

    if (dryRun) {
      const found = await LedgerBlock.exists({ transactionHash: event.tx_hash });
      if (found) existing += 1;
      else upserted += 1;
      continue;
    }

    const eventWrite = (session?: ClientSession): Promise<unknown> =>
      LedgerBlock.updateOne(
        { idempotencyKey: event.idempotency_key },
        {
          // Insert-only fields. MongoDB rejects a path that appears in both $setOnInsert
          // and $set ("would create a conflict"), so anything re-indexing should refresh
          // (milestoneEvent, dataHash, metadata) lives in $set only.
          $setOnInsert: {
            shipmentId,
            transactionHash: event.tx_hash,
            actor: 'stellar-indexer',
          },
          // milestoneEvent is in $set only: Mongo rejects the same path in both operators.
          // dataHash lives in $set (not $setOnInsert) so re-indexing backfills rows
          // written before it was promoted; Mongo rejects a path in both operators.
          $set: {
            milestoneEvent,
            metadata,
            confirmations,
            verified,
            schemaVersion: event.schema_version,
            eventCounter: event.event_counter,
            idempotencyKey: event.idempotency_key,
            network: cursorScope.network,
            contractId: event.contract_id,
            ...(dataHash !== undefined && { dataHash }),
          },
        },
        { upsert: true, ...(session && { session }) }
      );

    const res = persistCursor
      ? await persistEventAndCursor(
          eventWrite,
          cursor,
          cursorKey,
          new Date(event.ledger_closed_at),
          event.ledger
        )
      : await eventWrite();

    if ((res as { upsertedCount?: number } | undefined)?.upsertedCount) {
      upserted += 1;
      // #1044 — already-confirmed on first sight; otherwise reverifyAnchoredBlocks observes it later.
      if (verified) observeConfirmationLag(event.name, event.ledger_closed_at);
    } else {
      logger.debug(
        { eventId: event.id, txHash: event.tx_hash, eventName: event.name },
        'Duplicate chain event skipped (idempotent upsert)'
      );
    }

    if (event.name === CHAIN_EVENT_NAMES.ANCHOR) {
      await recordTelemetryConfirmation(adapter, event.tx_hash, event.ledger);
    } else if (event.name === CHAIN_EVENT_NAMES.ESCROW_RELEASE) {
      await recordPaymentConfirmation(adapter, event.tx_hash, event.ledger);
    } else if (event.name === CHAIN_EVENT_NAMES.DISPUTE_RESOLVED) {
      // #1036 — the DB mirrors the resolution outcome from the chain event;
      // it is never decided locally by the service that submitted resolve_dispute.
      await applyDisputeResolution(event.data[0], event.data[1]);
    }

    await enqueueChainWebhookEvent({
      eventId: event.id,
      eventName: event.name,
      shipmentId,
      txHash: event.tx_hash,
      ledger: event.ledger,
      occurredAt: event.ledger_closed_at,
      ...(dataHash && { dataHash }),
    });

    if (cursor && persistCursor) {
      recordIndexerCursorEvent(event.ledger_closed_at);
    }
  }

  if (dryRun) {
    return { processed, upserted, existing, lastCursor: cursor };
  }

  await updatePendingConfirmations(adapter);
  const reverified = await reverifyAnchoredBlocks(adapter);

  return { processed, upserted, lastCursor: cursor, reverified };
}

export interface DeadLetterReplaySummary {
  attempted: number;
  replayed: number;
  failed: number;
}

/** Revalidates pending dead letters and indexes those accepted by the current chain spec. */
export async function replayIndexerDeadLetters(
  adapter: ChainAdapter = getChainAdapter(),
  limit = 100
): Promise<DeadLetterReplaySummary> {
  const records = await IndexerDeadLetterModel.find({ status: 'pending' })
    .sort({ createdAt: 1 })
    .limit(limit);
  const summary: DeadLetterReplaySummary = { attempted: records.length, replayed: 0, failed: 0 };

  for (const record of records) {
    try {
      const event = parseChainEvent(record.candidatePayload);
      await indexChainEvent(adapter, event);
      await IndexerDeadLetterModel.updateOne(
        { _id: record._id },
        { $set: { status: 'replayed', replayedAt: new Date() }, $unset: { replayError: 1 } }
      );
      summary.replayed += 1;
    } catch (err) {
      const replayError = err instanceof Error ? err.message : String(err);
      await IndexerDeadLetterModel.updateOne({ _id: record._id }, { $set: { replayError } });
      logger.warn(
        { deadLetterId: record._id.toString(), replayError },
        'Dead-letter replay failed'
      );
      summary.failed += 1;
    }
  }

  return summary;
}

async function processIndexerJob(_job: Job): Promise<IndexerSummary> {
  const adapter = getChainAdapter();
  await seedCursorAgeMetric(
    buildIndexerCursorKey(config.stellarNetwork, config.escrowContractId ?? 'unknown')
  );
  const summary = await indexStellarTransactions(adapter);
  recordIndexerPoll();
  logger.info(summary, 'Stellar indexer event stream cycle complete');

  // Confirmation tracking for anchored telemetry (#818). Runs after indexing and
  // never fails the indexer cycle.
  if (
    typeof adapter.getLatestLedger === 'function' &&
    typeof adapter.getTransactionLedger === 'function'
  ) {
    try {
      const confirmation = await confirmAnchoredTelemetry({
        getLatestLedger: () => adapter.getLatestLedger!(),
        getTransactionLedger: txHash => adapter.getTransactionLedger!(txHash),
      });
      logger.info(confirmation, 'Telemetry confirmation cycle complete');
    } catch (err) {
      logger.error({ err }, 'Telemetry confirmation cycle failed');
    }
  }

  return summary;
}

export async function startStellarIndexerWorker(): Promise<Worker> {
  startMetricsServer();
  await connectMongo(config.mongoUri);

  const queue = new Queue(STELLAR_INDEXER_QUEUE, { connection: getBullMQConnection() });
  await queue.add(
    STELLAR_INDEXER_JOB,
    {},
    {
      jobId: STELLAR_INDEXER_JOB,
      repeat: { every: 30_000 },
      attempts: 5,
      backoff: { type: 'exponential', delay: 5_000 },
      removeOnComplete: 100,
      removeOnFail: 100,
    }
  );

  const worker = new Worker(STELLAR_INDEXER_QUEUE, async job => processIndexerJob(job), {
    connection: getBullMQConnection(),
    concurrency: 1,
  });

  worker.on('failed', (job, err) => {
    logger.error({ jobId: job?.id, err }, 'Stellar indexer job failed');
  });

  worker.on('completed', job => {
    logger.info({ jobId: job.id }, 'Stellar indexer job completed');
  });

  return worker;
}

const isDirectRun =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  startStellarIndexerWorker().catch(err => {
    logger.error({ err }, 'Stellar indexer worker bootstrap failed');
    process.exitCode = 1;
  });
}
