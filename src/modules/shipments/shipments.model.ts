import { Schema, model, Types } from 'mongoose';
import { isoDatePlugin } from '../../shared/plugins/isoDatePlugin.js';
import { ShipmentStatus } from '../../shared/types/shipment.js';
import type { IShipment } from '../../shared/types/shipment.js';

const MilestoneSchema = new Schema({
  name: { type: String, required: true },
  timestamp: { type: Date, required: true },
  description: { type: String },
  userId: { type: Schema.Types.ObjectId, ref: 'User' },
  walletAddress: { type: String },
  chainTxHash: { type: String },
  chainLedger: { type: Number },
});

MilestoneSchema.plugin(isoDatePlugin);

const DisputeSchema = new Schema(
  {
    referenceNumber: { type: String, required: true },
    status: {
      type: String,
      enum: ['PENDING', 'ESCROWED', 'RELEASED', 'DISPUTED', 'FAILED'],
      default: 'PENDING',
    },
    type: {
      type: String,
      enum: ['WRONG_GOODS', 'DAMAGED', 'NOT_DELIVERED', 'PAYMENT_DISAGREEMENT', 'OTHER'],
      required: true,
    },
    description: { type: String, required: true },
    evidenceUrl: { type: String },
  },
  { timestamps: true }
);

DisputeSchema.plugin(isoDatePlugin);

const ShipmentSchema = new Schema(
  {
    trackingNumber: { type: String, required: true, unique: true },
    origin: { type: String, required: true },
    destination: { type: String, required: true },
    enterpriseId: { type: Types.ObjectId, ref: 'Enterprise', required: true },
    logisticsId: { type: Types.ObjectId, ref: 'Logistics', required: true },
    status: { type: String, enum: Object.values(ShipmentStatus), default: ShipmentStatus.CREATED },
    priority: { type: String, enum: ['URGENT', 'STANDARD', 'ECONOMY'], default: 'STANDARD' },
    expectedDelivery: { type: Date },
    milestones: { type: [MilestoneSchema], default: [] },
    offChainMetadata: { type: Schema.Types.Mixed },
    stellarTokenId: { type: String },
    contractShipmentId: { type: Number, min: 0 },
    stellarTxHash: { type: String },
    chainStatus: { type: String },
    /** P13-08 — anchor hash from the indexed `shipment_created` event. */
    chainDataHash: { type: String },
    // #997 — embedded outbox: shipment write + enqueue are one atomic document write.
    chainOutbox: {
      type: {
        status: {
          type: String,
          enum: ['pending_chain', 'processing', 'anchored', 'failed'],
          default: 'pending_chain',
        },
        idempotencyKey: { type: String, required: true },
        attempts: { type: Number, default: 0 },
        availableAt: { type: Date, default: Date.now },
        processingAt: { type: Date },
        lastError: { type: String },
        txHash: { type: String },
        ledger: { type: Number },
      },
      default: undefined,
    },
    chainShipmentId: { type: String },
    deliveryProof: {
      url: { type: String },
      recipientSignatureName: { type: String },
      notes: { type: String },
      uploadedAt: { type: Date },
      canonicalPayload: { type: Schema.Types.Mixed },
      dataHash: { type: String },
      txHash: { type: String },
      ledger: { type: Number },
      anchorStatus: { type: String, enum: ['pending', 'anchored'] },
    },
    documents: {
      type: [
        new Schema(
          {
            url: { type: String, required: true },
            fileName: { type: String, required: true },
            mimeType: { type: String, required: true },
            type: {
              type: String,
              enum: [
                'BILL_OF_LADING',
                'CUSTOMS_DECLARATION',
                'INSURANCE_CERTIFICATE',
                'PACKING_LIST',
                'INVOICE',
                'OTHER',
              ],
              required: true,
            },
            size: { type: Number, required: true },
            uploadedBy: { type: Schema.Types.ObjectId, ref: 'User' },
            uploadedAt: { type: Date, required: true },
          },
          { _id: false }
        ),
      ],
      default: [],
    },
    photos: {
      type: [
        new Schema(
          {
            url: { type: String, required: true },
            fileName: { type: String, required: true },
            mimeType: { type: String, required: true },
            caption: { type: String },
            size: { type: Number, required: true },
            uploadedBy: { type: Schema.Types.ObjectId, ref: 'User' },
            uploadedAt: { type: Date, required: true },
          },
          { _id: false }
        ),
      ],
      default: [],
    },
    disputes: { type: [DisputeSchema], default: [] },
    deletedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

ShipmentSchema.plugin(isoDatePlugin);

// Optimizes filtering shipments by their operational status, sorted by creation date descending (newest first).
ShipmentSchema.index({ status: 1, createdAt: -1 });

// Optimizes retrieving shipments for a specific enterprise customer, sorted by creation date descending.
ShipmentSchema.index({ enterpriseId: 1, createdAt: -1 });

// Optimizes retrieving shipments for a specific logistics carrier, sorted by creation date descending.
ShipmentSchema.index({ logisticsId: 1, createdAt: -1 });

// Optimizes global shipment listings sorted by creation date descending with deterministic pagination.
ShipmentSchema.index({ createdAt: -1, _id: -1 });

// Multi-field text index for unified search across tracking number and locations.
ShipmentSchema.index({ trackingNumber: 'text', origin: 'text', destination: 'text' });

// #1043 — resolves indexed delivery events to a shipment. Sparse: most shipments have no on-chain id.
ShipmentSchema.index({ chainShipmentId: 1 }, { unique: true, sparse: true });

// Soft delete middleware
ShipmentSchema.pre(['find', 'findOne', 'findOneAndUpdate', 'countDocuments'], function () {
  this.where({ deletedAt: null });
});

ShipmentSchema.pre('aggregate', function () {
  this.pipeline().unshift({ $match: { deletedAt: null } });
});

export const Shipment = model<IShipment>('Shipment', ShipmentSchema);
export { ShipmentStatus };
