import mongoose from 'mongoose';
import { isoDatePlugin } from '../../shared/plugins/isoDatePlugin.js';

export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days — matches auth refresh/token lifetime
export const SESSION_TTL_MS = SESSION_TTL_SECONDS * 1000;

export interface ISession {
  _id: string;
  userId: mongoose.Types.ObjectId | string;
  jti: string;
  ip?: string;
  userAgent?: string;
  createdAt: Date;
  lastUsedAt: Date;
  expiresAt: Date;
}

const SessionSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    jti: { type: String, required: true, unique: true, index: true },
    ip: { type: String, required: false },
    userAgent: { type: String, required: false },
    lastUsedAt: { type: Date, default: () => new Date() },
    expiresAt: { type: Date, required: true, default: () => new Date(Date.now() + SESSION_TTL_MS) },
  },
  { timestamps: true }
);

SessionSchema.plugin(isoDatePlugin);

SessionSchema.index({ userId: 1, createdAt: -1 });
// #1161 — automatically expire stale session documents when expiresAt passes.
SessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const SessionModel = mongoose.model<ISession>('Session', SessionSchema);
