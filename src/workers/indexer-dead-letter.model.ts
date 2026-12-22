import mongoose, { Schema } from 'mongoose';
import { isoDatePlugin } from '../shared/plugins/isoDatePlugin.js';

export interface IndexerDeadLetterDocument {
  cursor: string;
  contractId: string;
  rawPayload: unknown;
  candidatePayload: unknown;
  error: string;
  status: 'pending' | 'replayed';
  replayError?: string;
  replayedAt?: Date;
  deletedAt?: Date | null;
}

const IndexerDeadLetterSchema = new Schema<IndexerDeadLetterDocument>(
  {
    cursor: { type: String, required: true },
    contractId: { type: String, required: true },
    rawPayload: { type: Schema.Types.Mixed, required: true },
    candidatePayload: { type: Schema.Types.Mixed, required: true },
    error: { type: String, required: true },
    status: { type: String, enum: ['pending', 'replayed'], default: 'pending', required: true },
    replayError: { type: String },
    replayedAt: { type: Date },
    deletedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

IndexerDeadLetterSchema.plugin(isoDatePlugin);

IndexerDeadLetterSchema.index({ status: 1, createdAt: 1 });

// Soft delete middleware — exclude deleted dead letters from all queries.
IndexerDeadLetterSchema.pre(['find', 'findOne', 'findOneAndUpdate', 'countDocuments'], function () {
  this.where({ deletedAt: null });
});

IndexerDeadLetterSchema.pre('aggregate', function () {
  this.pipeline().unshift({ $match: { deletedAt: null } });
});

export const IndexerDeadLetterModel =
  mongoose.models.IndexerDeadLetter ||
  mongoose.model<IndexerDeadLetterDocument>('IndexerDeadLetter', IndexerDeadLetterSchema);
