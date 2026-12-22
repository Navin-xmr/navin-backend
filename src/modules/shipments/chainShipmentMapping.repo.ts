import { Types } from 'mongoose';
import { Shipment } from './shipments.model.js';
import {
  ChainShipmentIdCounter,
  ChainShipmentMapping,
  type ChainNetwork,
  type IChainShipmentMapping,
} from './chainShipmentMapping.model.js';
import { AppError, ErrorCodes } from '../../shared/http/errors.js';
import { U64StringSchema } from '../../shared/types/chain.js';
import type { ShipmentCreatedEvent } from '../../shared/types/chain.js';
import { logger } from '../../shared/logger/logger.js';
import { resolveShipmentCreatedMapping } from './chainShipmentMapping.js';

/** One MongoDB shipment ↔ one on-chain `u64` shipment id, scoped to a deployment. */
export interface ChainShipmentIdMapping {
  /** MongoDB `_id` of the shipment (24-char hex) — the backend identity. */
  shipmentId: string;
  /** Contract `u64` shipment id as a canonical decimal string (`UpdateStatusArgs.shipment_id`). */
  chainShipmentId: string;
  /** Deployment the id was allocated on. */
  network: ChainNetwork;
  /** Allocation time, ISO 8601 UTC. Allocations are permanent. */
  allocatedAt: string;
  /** Creation metadata — absent until the anchoring transaction is confirmed. */
  contractId?: string;
  txHash?: string;
  ledger?: number;
}

/** Where the shipment was anchored; recorded once the create transaction confirms. */
export interface ChainShipmentAnchor {
  contractId?: string;
  txHash: string;
  ledger: number;
}

/** Lookup key for the mapping — a mapping is 1:1 per `(network, shipmentId)`. */
export interface ChainShipmentLookup {
  shipmentId: string;
  network: ChainNetwork;
}

/** Indexed `shipment_created` event plus the DB shipment it resolved to, if any. */
export interface ChainShipmentCreatedInput {
  network: ChainNetwork;
  event: ShipmentCreatedEvent;
  shipmentId: string | null;
}

/**
 * Repository seam for the ObjectId ↔ on-chain `u64` mapping (P11-10,
 * `docs/adr-objectid-chain-shipment-id.md`). Callers depend on this interface,
 * never on the models or on the raw sequence.
 */
export interface ChainShipmentMappingRepository {
  /** Existing mapping, or `null` when the shipment has no on-chain id yet. Never allocates. */
  read(input: ChainShipmentLookup): Promise<ChainShipmentIdMapping | null>;
  /**
   * Idempotent read-or-allocate. Rejects with `ERR_SHIPMENT_NOT_FOUND` when the
   * shipment row is missing or soft-deleted, so an id is never minted for a
   * shipment that does not exist.
   */
  allocate(input: ChainShipmentLookup): Promise<ChainShipmentIdMapping>;
  /**
   * Attach creation metadata to an existing mapping. The first anchor wins: a
   * mapping that already has a `txHash` is returned unchanged, so replays are
   * harmless. Rejects with `ERR_SHIPMENT_NOT_FOUND` when no mapping exists.
   */
  recordAnchor(
    input: ChainShipmentLookup,
    anchor: ChainShipmentAnchor
  ): Promise<ChainShipmentIdMapping>;
  /**
   * Persist an indexed `shipment_created` event. Idempotent, and never re-points
   * or renumbers an existing mapping: anything that cannot be linked safely stays
   * quarantined.
   */
  recordCreatedEvent(input: ChainShipmentCreatedInput): Promise<void>;
}

/** `chainShipmentId` collisions tolerated before allocation gives up. */
export const MAX_ALLOCATION_ATTEMPTS = 5;

/**
 * Prefix for the `Symbol` derived for `anchor` / `init_escrow` / `release_escrow`,
 * which still declare `shipment_id: Symbol`. `nv_` plus a 20-digit `u64` is 23
 * characters, inside the `[A-Za-z0-9_]{1,32}` Symbol limit.
 */
export const CHAIN_SHIPMENT_ID_SYMBOL_PREFIX = 'nv_';

/** MongoDB duplicate-key error code. */
const DUPLICATE_KEY_ERROR_CODE = 11000;

type MappingFilter = { shipmentId: Types.ObjectId; network: ChainNetwork };
type MappingFields = MappingFilter &
  Pick<IChainShipmentMapping, 'chainShipmentId' | 'createdAt'> &
  Partial<Pick<IChainShipmentMapping, 'contractId' | 'txHash' | 'ledger'>>;

function sequenceId(network: ChainNetwork): string {
  return `shipment_chain_id:${network}`;
}

function isDuplicateKeyError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === DUPLICATE_KEY_ERROR_CODE
  );
}

function toMapping(
  doc: Omit<MappingFields, 'shipmentId'>,
  shipmentId: Types.ObjectId
): ChainShipmentIdMapping {
  return {
    shipmentId: shipmentId.toString(),
    chainShipmentId: doc.chainShipmentId,
    network: doc.network,
    allocatedAt: doc.createdAt.toISOString(),
    ...(doc.contractId ? { contractId: doc.contractId } : {}),
    ...(doc.txHash ? { txHash: doc.txHash } : {}),
    ...(doc.ledger !== undefined && doc.ledger !== null ? { ledger: doc.ledger } : {}),
  };
}

function requireObjectId(shipmentId: string): Types.ObjectId {
  if (!Types.ObjectId.isValid(shipmentId)) {
    throw new AppError(400, 'Invalid shipment id', ErrorCodes.BAD_REQUEST, { shipmentId });
  }
  return new Types.ObjectId(shipmentId);
}

/** Natural key of a mapping row: one u64 per shipment per deployment. */
function mappingFilter(input: ChainShipmentLookup): MappingFilter {
  return { shipmentId: requireObjectId(input.shipmentId), network: input.network };
}

/**
 * Atomically reserve the next `u64` for the deployment. A gap (abandoned
 * reservation, lost insert race) is accepted: the contract only requires ids to
 * be unique, not contiguous.
 */
async function reserveChainShipmentId(network: ChainNetwork): Promise<string> {
  const counter = await ChainShipmentIdCounter.findOneAndUpdate(
    { _id: sequenceId(network) },
    { $inc: { sequence: 1 } },
    { new: true, upsert: true }
  ).lean();

  const parsed = counter ? U64StringSchema.safeParse(String(counter.sequence)) : null;
  if (!parsed || !parsed.success) {
    throw new AppError(500, 'Invalid chain id sequence', ErrorCodes.INTERNAL_ERROR);
  }
  return parsed.data;
}

/** Existing mapping for a shipment, or `null`. Never allocates. */
export async function readChainShipmentMapping(
  input: ChainShipmentLookup
): Promise<ChainShipmentIdMapping | null> {
  const filter = mappingFilter(input);
  const doc = await ChainShipmentMapping.findOne(filter).lean<IChainShipmentMapping>();
  return doc ? toMapping(doc, filter.shipmentId) : null;
}

/**
 * Read-or-allocate the on-chain `u64` shipment id. Safe to call repeatedly and
 * concurrently: the first caller wins, every other caller reads the winner back.
 */
export async function allocateChainShipmentMapping(
  input: ChainShipmentLookup
): Promise<ChainShipmentIdMapping> {
  const filter = mappingFilter(input);

  // Creation ordering: the mapping is written before the first chain call, and an
  // existing mapping is always reused — never re-allocated, never renumbered.
  const existing = await ChainShipmentMapping.findOne(filter).lean<IChainShipmentMapping>();
  if (existing) {
    return toMapping(existing, filter.shipmentId);
  }

  // "Mapping requested for a shipment that does not exist": refuse rather than mint
  // an id that could later be attached to a different shipment. Soft-deleted rows
  // are excluded by the model's pre-hooks, so they count as missing here too.
  const shipment = await Shipment.findOne({ _id: filter.shipmentId }).lean();
  if (!shipment) {
    throw new AppError(404, 'Shipment not found', ErrorCodes.SHIPMENT_NOT_FOUND, {
      shipmentId: input.shipmentId,
    });
  }

  for (let attempt = 0; attempt < MAX_ALLOCATION_ATTEMPTS; attempt += 1) {
    const chainShipmentId = await reserveChainShipmentId(input.network);
    const payload = {
      shipmentId: filter.shipmentId,
      chainShipmentId,
      network: input.network,
      status: 'MAPPED' as const,
    };

    try {
      const created = await ChainShipmentMapping.create(payload);
      return toMapping(created, filter.shipmentId);
    } catch (error) {
      if (!isDuplicateKeyError(error)) {
        throw error;
      }

      // A concurrent allocator won the (network, shipmentId) slot — adopt its id.
      const winner = await ChainShipmentMapping.findOne(filter).lean<IChainShipmentMapping>();
      if (winner) {
        return toMapping(winner, filter.shipmentId);
      }

      // Otherwise the reserved value already belongs to another shipment: retry.
    }
  }

  throw new AppError(500, 'Chain id allocation failed', ErrorCodes.INTERNAL_ERROR);
}

/**
 * Record where a shipment was anchored. Conditional on `txHash` being unset, so
 * two racing workers cannot overwrite each other and a replay never rewrites history.
 */
export async function recordChainShipmentAnchor(
  input: ChainShipmentLookup,
  anchor: ChainShipmentAnchor
): Promise<ChainShipmentIdMapping> {
  const filter = mappingFilter(input);
  const updated = await ChainShipmentMapping.findOneAndUpdate(
    { ...filter, txHash: { $exists: false } },
    {
      $set: {
        txHash: anchor.txHash,
        ledger: anchor.ledger,
        ...(anchor.contractId ? { contractId: anchor.contractId } : {}),
      },
    },
    { new: true }
  ).lean<IChainShipmentMapping>();
  if (updated) {
    return toMapping(updated, filter.shipmentId);
  }

  const current = await ChainShipmentMapping.findOne(filter).lean<IChainShipmentMapping>();
  if (!current) {
    throw new AppError(404, 'Shipment has no on-chain id', ErrorCodes.SHIPMENT_NOT_FOUND, {
      shipmentId: input.shipmentId,
    });
  }
  return toMapping(current, filter.shipmentId);
}

/**
 * Store the event, then link it to its shipment when that is safe. An event is left
 * quarantined when its id is not a `u64` (a legacy Symbol would be unusable for
 * `update_status`), when the id already belongs to another shipment, or when the
 * shipment already has a different id.
 */
export async function recordShipmentCreatedEvent(input: ChainShipmentCreatedInput): Promise<void> {
  const { event, network } = input;
  const { chainShipmentId, sender, receiver, dataHash, shipmentId } = resolveShipmentCreatedMapping(
    event,
    input.shipmentId ? { id: input.shipmentId } : null
  );

  await ChainShipmentMapping.updateOne(
    { network, chainShipmentId },
    {
      $setOnInsert: {
        network,
        chainShipmentId,
        shipmentId: null,
        contractId: event.contract_id,
        sender,
        receiver,
        dataHash,
        txHash: event.tx_hash,
        ledger: event.ledger,
        status: 'QUARANTINED',
      },
    },
    { upsert: true }
  );

  if (!shipmentId) return;

  if (!U64StringSchema.safeParse(chainShipmentId).success) {
    logger.info(
      { chainShipmentId, shipmentId, network },
      'shipment_created id is not a u64; event kept quarantined'
    );
    return;
  }

  const target = requireObjectId(shipmentId);
  let linked = false;
  try {
    const result = await ChainShipmentMapping.updateOne(
      { network, chainShipmentId, shipmentId: { $in: [null, target] } },
      { $set: { shipmentId: target, status: 'MAPPED', sender, receiver, dataHash } }
    );
    linked = result.matchedCount === 1;
  } catch (error) {
    if (!isDuplicateKeyError(error)) {
      throw error;
    }
  }

  if (!linked) {
    logger.error(
      { chainShipmentId, shipmentId, network, txHash: event.tx_hash },
      'shipment_created conflicts with an existing on-chain id mapping; not linked'
    );
  }
}

/**
 * Derived `Symbol` for the `Symbol`-typed chain functions, so anchoring/escrow and
 * `update_status` address the same numeric shipment identity. The value is validated
 * as a u64 first: `nv_0x1f` is a legal Symbol but a nonsense shipment id.
 */
export function chainShipmentIdSymbol(chainShipmentId: string): string {
  const parsed = U64StringSchema.safeParse(chainShipmentId);
  if (!parsed.success) {
    throw new AppError(500, 'Invalid chain shipment id', ErrorCodes.INTERNAL_ERROR);
  }
  return `${CHAIN_SHIPMENT_ID_SYMBOL_PREFIX}${parsed.data}`;
}

/** Injectable binding of the mapping repository. */
export const chainShipmentMappingRepository: ChainShipmentMappingRepository = {
  read: readChainShipmentMapping,
  allocate: allocateChainShipmentMapping,
  recordAnchor: recordChainShipmentAnchor,
  recordCreatedEvent: recordShipmentCreatedEvent,
};
