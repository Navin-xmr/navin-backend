import mongoose from 'mongoose';
import { isoDatePlugin } from '../../shared/plugins/isoDatePlugin.js';
import { softDeletePlugin } from '../../shared/plugins/softDeletePlugin.js';

export interface ITemplate {
  _id?: string;
  name: string;
  description?: string;
  createdAt?: Date;
  updatedAt?: Date;
  deletedAt?: Date | null;
}

const TemplateSchema = new mongoose.Schema(
  {
    name: { type: String, required: true },
    description: { type: String },
  },
  { timestamps: true }
);

TemplateSchema.plugin(isoDatePlugin);

// Soft-delete pre-hooks: exclude deleted records from default queries
TemplateSchema.plugin(softDeletePlugin);
// Strip internal fields from JSON output
TemplateSchema.set('toJSON', {
  transform: (_doc, ret) => {
    const result = ret as Record<string, unknown>;
    delete result.__v;
    return result;
  },
});

export const TemplateModel = mongoose.model<ITemplate>('Template', TemplateSchema);
