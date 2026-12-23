import mongoose from 'mongoose';
import { isoDatePlugin } from '../../shared/plugins/isoDatePlugin.js';
import { IOrganization, OrganizationType } from '../../shared/types/user.js';
import { softDeletePlugin } from '../../shared/plugins/softDeletePlugin.js';

const OrganizationSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, unique: true },
    type: { type: String, enum: Object.values(OrganizationType), required: true },
    settings: { type: mongoose.Schema.Types.Mixed, default: {} },
    /** On-chain company address (#1042) — set to provision the on-chain company role. */
    walletAddress: { type: String },
  },
  { timestamps: true }
);

OrganizationSchema.plugin(isoDatePlugin);
OrganizationSchema.plugin(softDeletePlugin);
export const OrganizationModel = mongoose.model<IOrganization>('Organization', OrganizationSchema);
export { OrganizationType };
