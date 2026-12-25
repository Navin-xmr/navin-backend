import { Schema, model, Types } from 'mongoose';

import { isoDatePlugin } from '../../shared/plugins/isoDatePlugin.js';

/**
 * Deployment a mapping belongs to. `testnet` and `public` are independent `u64`
 * keyspaces, so the same shipment has one mapping per network.
 */
export type ChainNetwork = 'testnet' | 'public';

/**
 * Single source of truth for on-chain shipment ids (P11-10, #1028, #1199).
 *
 * Rows come from the backend allocator or from an indexed `shipment_created`
 * event. Written only through `chainShipmentMapping.repo.ts`; see
 * `docs/adr-objectid-chain-shipment-id.md`.
 */
export interface IChainShipmentMapping {
  _id: Types.ObjectId;
  /** Canonical decimal `u64` when `MAPPED`; a quarantined event may hold any Symbol. */
  chainShipmentId: string;
  network: ChainNetwork;
  /** Null while the chain event is not linked to a DB shipment (quarantined, never dropped). */
  shipmentId?: Types.ObjectId | null;
  /** Contract the id belongs to. */
  contractId?: string;
  /** Event evidence — absent on allocated rows until `shipment_created` is indexed. */
  sender?: string;
  receiver?: string;
  dataHash?: string;
  /** Anchoring transaction — absent until it is confirmed. */
  txHash?: string;
  ledger?: number;
  status: 'MAPPED' | 'QUARANTINED';
  /** Never set by application code: ids are permanent once allocated. */
  deletedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const ChainShipmentMappingSchema = new Schema(
  {
    chainShipmentId: { type: String, required: true },
    network: { type: String, enum: ['testnet', 'public'], required: true },
    shipmentId: { type: Schema.Types.ObjectId, ref: 'Shipment', default: null },
    contractId: { type: String },
    sender: { type: String },
    receiver: { type: String },
    dataHash: { type: String },
    txHash: { type: String },
    ledger: { type: Number },
    status: { type: String, enum: ['MAPPED', 'QUARANTINED'], required: true },
    deletedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

ChainShipmentMappingSchema.plugin(isoDatePlugin);

// One shipment per on-chain id …
ChainShipmentMappingSchema.index({ network: 1, chainShipmentId: 1 }, { unique: true });

// … and one on-chain id per shipment. Partial, so quarantined rows (null) never collide.
ChainShipmentMappingSchema.index(
  { network: 1, shipmentId: 1 },
  { unique: true, partialFilterExpression: { shipmentId: { $type: 'objectId' } } }
);

ChainShipmentMappingSchema.pre(
  ['find', 'findOne', 'findOneAndUpdate', 'countDocuments'],
  function () {
    this.where({ deletedAt: null });
  }
);

ChainShipmentMappingSchema.pre('aggregate', function () {
  this.pipeline().unshift({ $match: { deletedAt: null } });
});

export const ChainShipmentMapping = model<IChainShipmentMapping>(
  'ChainShipmentMapping',
  ChainShipmentMappingSchema
);

/** Monotonic per-network counter; `_id` is `shipment_chain_id:<network>`. */
export interface IChainShipmentIdCounter {
  _id: string;
  /** Last `u64` handed out; `0` before the first allocation. */
  sequence: number;
  createdAt: Date;
  updatedAt: Date;
}

const ChainShipmentIdCounterSchema = new Schema(
  {
    _id: { type: String, required: true },
    sequence: { type: Number, required: true, default: 0, min: 0 },
  },
  {
    timestamps: true,
    // Keep the original collection: a fresh counter would re-issue ids already in use.
    collection: 'shipmentchainidsequences',
  }
);

ChainShipmentIdCounterSchema.plugin(isoDatePlugin);

// Deliberately not soft-deletable: hiding or resetting the counter would re-issue ids.
export const ChainShipmentIdCounter = model<IChainShipmentIdCounter>(
  'ChainShipmentIdCounter',
  ChainShipmentIdCounterSchema
);
