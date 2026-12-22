import { Schema, model, Types } from 'mongoose';
import { isoDatePlugin } from '../../shared/plugins/isoDatePlugin.js';

export enum PaymentStatus {
  PENDING = 'Pending',
  ESCROWED = 'Escrowed',
  RELEASED = 'Released',
  FAILED = 'Failed',
  DISPUTED = 'Disputed',
  /** P14-08 #1032 — set only after the `escrow_refunded` chain event is indexed. */
  REFUNDED = 'Refunded',
}

export interface IEscrowRelease {
  conditionDescription?: string;
  releasedAt?: Date;
  releasedBy?: string;
  disputedAt?: Date;
  disputeReason?: string;
  additionalNotes?: string;
  /** #1036 — SHA-256 of the dispute reason, required by the contract's `raise_dispute`. */
  disputeReasonHash?: string;
  /** #1036 — tx hash of the on-chain `raise_dispute` call. */
  disputeTxHash?: string;
  /** #1036 — tx hash of the on-chain `resolve_dispute` call, once submitted. */
  resolveTxHash?: string;
  /** #1036 — set only from the indexed `dispute_resolved` event, never decided locally. */
  disputeOutcome?: 'resolved' | 'rejected';
}

export interface IPayment {
  _id: string;
  shipmentId: Types.ObjectId;
  chainShipmentId?: number;
  organizationId: Types.ObjectId;
  amount: number;
  /** @deprecated Use `token` instead. Kept for backward compatibility. */
  tokenType: string;
  token: string;
  payerAddress?: string;
  payeeAddress?: string;
  status: PaymentStatus;
  stellarTxHash?: string;
  stellarTxLedger?: number;
  confirmations?: number;
  /** #1036 — escrow is frozen on-chain while a dispute is open. */
  escrowFrozen?: boolean;
  escrowRelease?: IEscrowRelease;
  /** P14-08 — chain truth for the refund, reconciled from `escrow_refunded`. */
  refundTxHash?: string;
  refundAmount?: string;
  createdAt: Date;
  updatedAt: Date;
  deletedAt?: Date;
}

const EscrowReleaseSchema = new Schema<IEscrowRelease>(
  {
    conditionDescription: { type: String },
    releasedAt: { type: Date },
    releasedBy: { type: String },
    disputedAt: { type: Date },
    disputeReason: { type: String },
    additionalNotes: { type: String },
    disputeReasonHash: { type: String },
    disputeTxHash: { type: String },
    resolveTxHash: { type: String },
    disputeOutcome: { type: String, enum: ['resolved', 'rejected'] },
  },
  { _id: false }
);

const PaymentSchema = new Schema<IPayment>(
  {
    shipmentId: {
      type: Schema.Types.ObjectId,
      ref: 'Shipment',
      required: true,
    },
    chainShipmentId: { type: Number, min: 0 },
    organizationId: {
      type: Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
    },
    amount: {
      type: Number,
      required: true,
      validate: {
        validator: (v: number) => v > 0,
        message: 'Amount must be positive',
      },
    },
    tokenType: {
      type: String,
      required: false,
      enum: ['XLMN', 'USDC', 'Other'],
    },
    token: {
      type: String,
      required: true,
      enum: ['XLMN', 'USDC', 'Other'],
    },
    payerAddress: { type: String },
    payeeAddress: { type: String },
    status: {
      type: String,
      enum: Object.values(PaymentStatus),
      default: PaymentStatus.PENDING,
    },
    stellarTxHash: { type: String },
    stellarTxLedger: { type: Number },
    confirmations: { type: Number, default: 0 },
    escrowFrozen: { type: Boolean, default: false },
    escrowRelease: { type: EscrowReleaseSchema },
    refundTxHash: { type: String },
    refundAmount: { type: String },
    deletedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

PaymentSchema.plugin(isoDatePlugin);

// Optimizes retrieving payments associated with an organization, sorted by creation date descending (newest first) for invoicing/billing views.
PaymentSchema.index({ organizationId: 1, createdAt: -1 });
PaymentSchema.index({ shipmentId: 1 });
PaymentSchema.index({ status: 1 });
PaymentSchema.index({ stellarTxHash: 1 });

// Soft delete middleware
PaymentSchema.pre(['find', 'findOne', 'findOneAndUpdate', 'countDocuments'], function () {
  this.where({ deletedAt: null });
});

PaymentSchema.pre('aggregate', function () {
  this.pipeline().unshift({ $match: { deletedAt: null } });
});

export const PaymentModel = model<IPayment>('Payment', PaymentSchema);
