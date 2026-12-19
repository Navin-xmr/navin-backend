import { Types } from 'mongoose';
import { PaymentModel, PaymentStatus, type IPayment } from './payments.model.js';

export async function createPayment(input: {
  shipmentId: string | Types.ObjectId;
  organizationId: string | Types.ObjectId;
  amount: number;
  token: string;
  tokenType?: string;
  payerAddress?: string;
  payeeAddress?: string;
  status?: PaymentStatus;
}): Promise<IPayment> {
  return PaymentModel.create({
    shipmentId: new Types.ObjectId(input.shipmentId),
    organizationId: new Types.ObjectId(input.organizationId),
    amount: input.amount,
    token: input.token,
    tokenType: input.tokenType ?? input.token,
    payerAddress: input.payerAddress,
    payeeAddress: input.payeeAddress,
    status: input.status || PaymentStatus.PENDING,
  });
}

export async function getPaymentById(
  id: string,
  organizationId?: string
): Promise<IPayment | null> {
  return PaymentModel.findOne({
    _id: new Types.ObjectId(id),
    ...(organizationId && { organizationId: new Types.ObjectId(organizationId) }),
  }).lean();
}

export interface PaymentsPage {
  data: IPayment[];
  total: number;
  hasMore: boolean;
  nextCursor: string | null;
}

interface CompoundPaymentCursor {
  f: 'amount' | 'status' | 'createdAt';
  v: number | string;
  id: string;
}

/** Encodes a compound keyset cursor `(sortField, _id)` as base64url JSON. */
export function encodePaymentCursor(
  sortBy: string,
  row: Pick<IPayment, '_id' | 'amount' | 'status' | 'createdAt'>
): string {
  const id = row._id.toString();
  if (sortBy === 'amount') {
    const payload: CompoundPaymentCursor = { f: 'amount', v: row.amount, id };
    return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  }
  if (sortBy === 'status') {
    const payload: CompoundPaymentCursor = { f: 'status', v: row.status, id };
    return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  }
  return id;
}

/** Decodes a compound keyset cursor if valid; returns null for plain ObjectId cursors. */
export function decodePaymentCursor(cursor: string): CompoundPaymentCursor | null {
  if (Types.ObjectId.isValid(cursor) && /^[0-9a-fA-F]{24}$/.test(cursor)) {
    return null;
  }
  try {
    const decoded = JSON.parse(
      Buffer.from(cursor, 'base64url').toString('utf8')
    ) as Partial<CompoundPaymentCursor>;
    if (
      (decoded.f === 'amount' || decoded.f === 'status' || decoded.f === 'createdAt') &&
      decoded.v !== undefined &&
      typeof decoded.id === 'string' &&
      Types.ObjectId.isValid(decoded.id)
    ) {
      return decoded as CompoundPaymentCursor;
    }
  } catch {
    // Fall through to null for invalid tokens.
  }
  return null;
}

export async function getPaymentsByOrganization(
  organizationId: string,
  filters?: {
    status?: PaymentStatus;
    shipmentId?: string;
    sortBy?: string;
    sortOrder?: 'asc' | 'desc';
    limit?: number;
    cursor?: string;
    page?: number;
  }
): Promise<PaymentsPage> {
  const limit = filters?.limit ?? 20;
  const query: Record<string, unknown> = {
    organizationId: new Types.ObjectId(organizationId),
  };

  if (filters?.status) {
    query.status = filters.status;
  }

  if (filters?.shipmentId) {
    query.shipmentId = new Types.ObjectId(filters.shipmentId);
  }

  // Build sort object with deterministic _id tie-breaker
  const sortBy = filters?.sortBy ?? 'createdAt';
  const sortOrder = filters?.sortOrder === 'asc' ? 1 : -1;
  const sort: Record<string, 1 | -1> = { [sortBy]: sortOrder, _id: sortOrder };

  // Pagination: prefer page-based if provided, otherwise cursor-based
  let data: IPayment[];
  const total = await PaymentModel.countDocuments({
    organizationId: new Types.ObjectId(organizationId),
    ...(filters?.status ? { status: filters.status } : {}),
    ...(filters?.shipmentId ? { shipmentId: new Types.ObjectId(filters.shipmentId) } : {}),
  });

  if (filters?.page !== undefined) {
    // Offset-based pagination
    const skip = Math.max(0, (filters.page - 1) * limit);
    data = await PaymentModel.find(query).sort(sort).skip(skip).limit(limit).lean();

    return {
      data,
      total,
      hasMore: skip + data.length < total,
      nextCursor: null,
    };
  } else {
    // Cursor-based pagination with compound keyset support for amount/status sorts
    if (filters?.cursor) {
      const cmp = sortOrder === 1 ? '$gt' : '$lt';
      const compound = decodePaymentCursor(filters.cursor);
      if (compound && compound.f === sortBy) {
        const cursorValue =
          compound.f === 'createdAt' && typeof compound.v === 'string'
            ? new Date(compound.v)
            : compound.v;
        query.$or = [
          { [sortBy]: { [cmp]: cursorValue } },
          { [sortBy]: cursorValue, _id: { [cmp]: new Types.ObjectId(compound.id) } },
        ];
      } else if (Types.ObjectId.isValid(filters.cursor)) {
        query._id = { [cmp]: new Types.ObjectId(filters.cursor) };
      }
    }

    data = await PaymentModel.find(query)
      .sort(sort)
      .limit(limit + 1)
      .lean();

    const hasMore = data.length > limit;
    if (hasMore) data.pop();

    return {
      data,
      total,
      hasMore,
      nextCursor: hasMore ? encodePaymentCursor(sortBy, data[data.length - 1]) : null,
    };
  }
}

export async function updatePaymentStatus(
  id: string,
  status: PaymentStatus,
  stellarTxHash?: string,
  organizationId?: string
): Promise<IPayment | null> {
  return PaymentModel.findOneAndUpdate(
    {
      _id: new Types.ObjectId(id),
      ...(organizationId && { organizationId: new Types.ObjectId(organizationId) }),
    },
    {
      status,
      ...(stellarTxHash && { stellarTxHash }),
    },
    { new: true }
  ).lean();
}

/**
 * P14-08 — atomically reconcile a refund, guarded so a released or already
 * refunded settlement can never be refunded twice.
 */
export async function refundPayment(
  id: string,
  amount: string,
  txHash: string
): Promise<IPayment | null> {
  return PaymentModel.findOneAndUpdate(
    {
      _id: new Types.ObjectId(id),
      status: { $nin: [PaymentStatus.RELEASED, PaymentStatus.REFUNDED] },
    },
    {
      $set: {
        status: PaymentStatus.REFUNDED,
        refundAmount: amount,
        refundTxHash: txHash,
      },
    },
    { new: true }
  ).lean();
}

export async function getPaymentByShipmentId(shipmentId: string): Promise<IPayment | null> {
  return PaymentModel.findOne({ shipmentId: new Types.ObjectId(shipmentId) }).lean();
}

export async function deletePayment(id: string): Promise<IPayment | null> {
  return PaymentModel.findByIdAndUpdate(id, { deletedAt: new Date() }, { new: true }).lean();
}

export interface SettlementSummaryAggResult {
  totalReleased: number;
  totalInEscrow: number;
  totalPending: number;
}

export async function aggregateSettlementSummary(
  organizationId: string,
  since: Date
): Promise<SettlementSummaryAggResult> {
  const [result] = await PaymentModel.aggregate<SettlementSummaryAggResult>([
    {
      $match: {
        organizationId: new Types.ObjectId(organizationId),
        createdAt: { $gte: since },
      },
    },
    {
      $group: {
        _id: null,
        totalReleased: {
          $sum: { $cond: [{ $eq: ['$status', PaymentStatus.RELEASED] }, '$amount', 0] },
        },
        totalInEscrow: {
          $sum: { $cond: [{ $eq: ['$status', PaymentStatus.ESCROWED] }, '$amount', 0] },
        },
        totalPending: {
          $sum: { $cond: [{ $eq: ['$status', PaymentStatus.PENDING] }, '$amount', 0] },
        },
      },
    },
    {
      $project: { _id: 0, totalReleased: 1, totalInEscrow: 1, totalPending: 1 },
    },
  ]);

  return result ?? { totalReleased: 0, totalInEscrow: 0, totalPending: 0 };
}

export async function buildSettlementSparkline(
  organizationId: string,
  since: Date,
  days: number
): Promise<number[]> {
  const rows = await PaymentModel.aggregate<{ _id: string; total: number }>([
    {
      $match: {
        organizationId: new Types.ObjectId(organizationId),
        createdAt: { $gte: since },
        status: PaymentStatus.RELEASED,
      },
    },
    {
      $group: {
        _id: {
          $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: 'UTC' },
        },
        total: { $sum: '$amount' },
      },
    },
  ]);

  const map = new Map<string, number>(rows.map(r => [r._id, r.total]));

  // Build a dense array of `days` entries starting from `since`
  return Array.from({ length: days }, (_, i) => {
    const d = new Date(since);
    d.setUTCDate(d.getUTCDate() + i);
    const key = d.toISOString().slice(0, 10);
    return map.get(key) ?? 0;
  });
}

export async function disputePayment(
  id: string,
  disputeReason: string,
  additionalNotes?: string,
  chainInfo?: { reasonHash: string; txHash: string },
  organizationId?: string
): Promise<IPayment | null> {
  return PaymentModel.findOneAndUpdate(
    {
      _id: new Types.ObjectId(id),
      ...(organizationId && { organizationId: new Types.ObjectId(organizationId) }),
    },
    {
      status: PaymentStatus.DISPUTED,
      // #1036 — escrow is frozen on-chain the moment raise_dispute confirms.
      ...(chainInfo && { escrowFrozen: true }),
      'escrowRelease.disputedAt': new Date(),
      'escrowRelease.disputeReason': disputeReason,
      ...(additionalNotes ? { 'escrowRelease.additionalNotes': additionalNotes } : {}),
      ...(chainInfo && {
        'escrowRelease.disputeReasonHash': chainInfo.reasonHash,
        'escrowRelease.disputeTxHash': chainInfo.txHash,
      }),
    },
    { new: true }
  ).lean();
}

/**
 * #1036 — records that `resolve_dispute` was submitted on-chain. The payment
 * stays DISPUTED/frozen until the indexed `dispute_resolved` event decides
 * the outcome (see src/workers/stellar-indexer.worker.ts) — never here.
 */
export async function submitDisputeResolution(
  id: string,
  resolveTxHash: string,
  organizationId?: string
): Promise<IPayment | null> {
  return PaymentModel.findOneAndUpdate(
    {
      _id: new Types.ObjectId(id),
      ...(organizationId && { organizationId: new Types.ObjectId(organizationId) }),
    },
    { 'escrowRelease.resolveTxHash': resolveTxHash },
    { new: true }
  ).lean();
}
