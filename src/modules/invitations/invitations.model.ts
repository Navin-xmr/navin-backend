import mongoose from 'mongoose';
import { isoDatePlugin } from '../../shared/plugins/isoDatePlugin.js';
import { softDeletePlugin } from '../../shared/plugins/softDeletePlugin.js';

export enum InvitationStatus {
  PENDING = 'PENDING',
  ACCEPTED = 'ACCEPTED',
  EXPIRED = 'EXPIRED',
  REVOKED = 'REVOKED',
}

export interface IInvitation {
  _id?: string;
  email: string;
  role: string;
  status: InvitationStatus;
  tokenHash: string;
  expiresAt: Date;
  message?: string;
  invitedBy: string;
  organizationId: string;
  createdAt?: Date;
  updatedAt?: Date;
  deletedAt?: Date | null;
}

const InvitationSchema = new mongoose.Schema(
  {
    email: { type: String, required: true, index: true },
    role: { type: String, required: true },
    status: {
      type: String,
      enum: Object.values(InvitationStatus),
      default: InvitationStatus.PENDING,
      index: true,
    },
    tokenHash: { type: String, required: true, unique: true, index: true },
    expiresAt: { type: Date, required: true, index: true },
    message: { type: String, required: false },
    invitedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
      index: true,
    },
  },
  { timestamps: true }
);

InvitationSchema.plugin(isoDatePlugin);

// Auto-expire invitations that exceed expiresAt
InvitationSchema.plugin(softDeletePlugin);
export const InvitationModel = mongoose.model<IInvitation>('Invitation', InvitationSchema);
