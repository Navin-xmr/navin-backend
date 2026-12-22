import { Types } from 'mongoose';
import { PaymentModel, PaymentStatus, type IPayment } from './payments.model.js';

export async function createPayment(input: {
  shipmentId: string | Types.ObjectId;
  chainShipmentId?: number;
  organizationId: string | Types.ObjectId;
  amount: number;
  token: string;
  tokenType?: string;
  payerAddress?: string;
  payeeAddress?: string;
  status?: PaymentStatus;
  stellarTxHash?: string;
  stellarTxLedger?: number;
}): Promise<IPayment> {
  return PaymentModel.create({
    shipmentId: new Types.ObjectId(input.shipmentId),
    chainShipmentId: input.chainShipmentId,
    organizationId: new Types.ObjectId(input.organizationId),
    amount: input.amount,
    token: input.token,
    tokenType: input.tokenType ?? input.token,
    payerAddress: input.payerAddress,
    payeeAddress: input.payeeAddress,
    status: input.status || PaymentStatus.PENDING,
    stellarTxHash: input.stellarTxHash,
    stellarTxLedger: input.stellarTxLedger,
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

  // Build sort object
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
    // Cursor-based pagination with compound cursor tokens.
    //
    // When sortBy is 'createdAt' (default), the cursor is just the _id string
    // (ObjectId timestamps match createdAt order, so a plain $lt on _id is
    // correct and backward-compatible).
    //
    // When sortBy is 'amount' or 'status', the cursor is a base64-encoded JSON
    // token: { v: <sortFieldValue>, id: <_id string> }.  We build a compound
    // filter that continues from the exact (sortField, _id) pair:
    //   (sortField < lastValue)  OR  (sortField = lastValue AND _id < lastId)
    // for descending order, mirrored for ascending.
    if (filters?.cursor) {
      if (sortBy === 'createdAt') {
        // Legacy plain-_id cursor — safe because ObjectId order = createdAt order.
        query._id = { $lt: new Types.ObjectId(filters.cursor) };
      } else {
        // Compound cursor: decode base64 JSON token.
        let token: { v: unknown; id: string };
        try {
          token = JSON.parse(Buffer.from(filters.cursor, 'base64url').toString('utf8')) as {
            v: unknown;
            id: string;
          };
        } catch {
          throw new Error('Invalid cursor token');
        }

        const cmpOp = sortOrder === 1 ? '$gt' : '$lt';
        query.$or = [
          { [sortBy]: { [cmpOp]: token.v } },
          { [sortBy]: token.v, _id: { [cmpOp]: new Types.ObjectId(token.id) } },
        ];
      }
    }

    data = await PaymentModel.find(query)
      .sort(sort)
      .limit(limit + 1)
      .lean();

    const hasMore = data.length > limit;
    if (hasMore) data.pop();

    let nextCursor: string | null = null;
    if (hasMore) {
      const last = data[data.length - 1];
      if (sortBy === 'createdAt') {
        nextCursor = last._id.toString();
      } else {
        nextCursor = Buffer.from(
          JSON.stringify({
            v: (last as unknown as Record<string, unknown>)[sortBy],
            id: last._id.toString(),
          }),
          'utf8'
        ).toString('base64url');
      }
    }

    return { data, total, hasMore, nextCursor };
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
