import { AppError, ErrorCodes } from '../../shared/http/errors.js';
import * as paymentsRepo from './payments.repo.js';
import { PaymentStatus } from './payments.model.js';
import type { IPayment } from './payments.model.js';
import type {
  CreatePaymentInput,
  UpdatePaymentStatusInput,
  DisputeSettlementInput,
  ResolveDisputeInput,
} from './payments.validation.js';
import { getStellarExplorerUrl } from '../../services/chain/explorer.js';
import { emitPaymentStatusChange } from '../../infra/socket/io.js';
import type { SettlementStatusPayload } from '../../shared/types/socketEvents.js';
import { auditLog } from '../../shared/utils/auditLog.js';
import { getChainActorAddress, getChainAdapter } from '../../services/chain/factory.js';
import { generateDataHash } from '../../shared/utils/crypto.js';
import { ShipmentStatus } from '../../shared/constants/shipments.js';
import { Shipment } from '../shipments/shipments.model.js';
import { amountToStroops } from './payments.reconciliation.js';

function amountToStroopsString(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new AppError(422, 'Amount must be a positive number', ErrorCodes.CHAIN_INVALID_AMOUNT);
  }
  const value = amount.toString().toLowerCase();
  const [coefficient, exponentText] = value.split('e');
  const exponent = Number(exponentText ?? 0);
  const [whole, fraction = ''] = coefficient.split('.');
  const digits = BigInt(`${whole}${fraction}`);
  const scale = fraction.length - exponent;
  if (scale > 7) {
    const divisor = 10n ** BigInt(scale - 7);
    if (digits % divisor !== 0n) {
      throw new AppError(
        422,
        'Amount exceeds the token precision of 7 decimals',
        ErrorCodes.CHAIN_INVALID_AMOUNT
      );
    }
    return (digits / divisor).toString();
  }
  return (digits * 10n ** BigInt(7 - scale)).toString();
}

function augmentPayment(payment: IPayment): IPayment & { explorerUrl?: string } {
  return {
    ...payment,
    explorerUrl: payment.stellarTxHash ? getStellarExplorerUrl(payment.stellarTxHash) : undefined,
  };
}

/**
 * Creates a payment record for a shipment.
 * @param {CreatePaymentInput & {organizationId: string}} input - Payment creation payload.
 * @returns {Promise<unknown>} Created payment document.
 * @throws {AppError} When payment data is invalid or creation fails.
 */
export async function createPaymentService(input: CreatePaymentInput & { organizationId: string }) {
  // Accept both `token` and legacy `tokenType`
  const token = input.token ?? (input.tokenType as string);
  let status = input.status || PaymentStatus.PENDING;
  let stellarTxHash: string | undefined;
  let stellarTxLedger: number | undefined;
  if (input.chainShipmentId !== undefined) {
    if (token !== 'XLMN') {
      throw new AppError(
        422,
        'Escrow deposits require the configured 7-decimal XLMN token',
        ErrorCodes.CHAIN_INVALID_AMOUNT
      );
    }
    if (!input.payerAddress) {
      throw new AppError(
        422,
        'payerAddress is required to fund escrow',
        ErrorCodes.CHAIN_UNAUTHORIZED
      );
    }
    const adapter = getChainAdapter();
    if (!adapter.depositEscrow) {
      throw new AppError(
        503,
        'Chain adapter does not support escrow deposits',
        ErrorCodes.CHAIN_UNKNOWN
      );
    }
    const receipt = await adapter.depositEscrow({
      from: input.payerAddress,
      shipment_id: input.chainShipmentId,
      amount: amountToStroopsString(input.amount),
    });
    status = PaymentStatus.ESCROWED;
    stellarTxHash = receipt.txHash;
    stellarTxLedger = receipt.ledger;
  }
  const payment = await paymentsRepo.createPayment({
    shipmentId: input.shipmentId,
    chainShipmentId: input.chainShipmentId,
    organizationId: input.organizationId,
    amount: input.amount,
    token,
    tokenType: token,
    payerAddress: input.payerAddress,
    payeeAddress: input.payeeAddress,
    status,
    stellarTxHash,
    stellarTxLedger,
  });

  return augmentPayment(payment);
}

/**
 * Retrieves a payment only when it belongs to the caller's organization.
 * @param {string} id - Payment ObjectId.
 * @param {string} organizationId - Authenticated caller's organization.
 * @returns {Promise<IPayment>} Payment record.
 * @throws {AppError} 404 when the payment is missing or belongs to another organization.
 */
export async function getPaymentByIdService(id: string, organizationId: string) {
  const payment = await paymentsRepo.getPaymentById(id, organizationId);
  if (!payment) {
    throw new AppError(404, 'Settlement not found', ErrorCodes.PAYMENT_NOT_FOUND);
  }
  return augmentPayment(payment);
}

export interface PaymentsResult {
  data: ReturnType<typeof augmentPayment>[];
  total: number;
  hasMore: boolean;
  nextCursor: string | null;
}

/**
 * Retrieves payments for an organization with optional pagination, status filtering, shipment filtering, and sorting.
 * @param {{organizationId: string; status?: PaymentStatus; shipmentId?: string; sortBy?: string; sortOrder?: 'asc' | 'desc'; limit?: number; cursor?: string; page?: number}} input - Payment query parameters.
 * @returns {Promise<PaymentsResult>} Paginated payment list with metadata.
 */
export async function getPaymentsService(input: {
  organizationId: string;
  status?: PaymentStatus;
  shipmentId?: string;
  sortBy?: string;
  sortOrder?: 'asc' | 'desc';
  limit?: number;
  cursor?: string;
  page?: number;
}): Promise<PaymentsResult> {
  const pageResult = await paymentsRepo.getPaymentsByOrganization(input.organizationId, {
    status: input.status,
    shipmentId: input.shipmentId,
    sortBy: input.sortBy,
    sortOrder: input.sortOrder,
    limit: input.limit,
    cursor: input.cursor,
    page: input.page,
  });
  return {
    data: pageResult.data.map(augmentPayment),
    total: pageResult.total,
    hasMore: pageResult.hasMore,
    nextCursor: pageResult.nextCursor,
  };
}

/**
 * Updates a payment status, scoped when called from an organization-authenticated request.
 * @param {string} id - Payment ObjectId.
 * @param {UpdatePaymentStatusInput} input - Status update fields.
 * @param {string} [organizationId] - Authenticated organization; omitted only for trusted workers.
 * @returns {Promise<IPayment>} Updated payment document.
 * @throws {AppError} 404 when the payment is missing or outside the supplied organization;
 * 500 when a trusted worker's update fails.
 */
export async function updatePaymentStatusService(
  id: string,
  input: UpdatePaymentStatusInput,
  organizationId?: string
) {
  const payment = await paymentsRepo.getPaymentById(id, organizationId);
  if (!payment) {
    throw new AppError(404, 'Settlement not found', ErrorCodes.PAYMENT_NOT_FOUND);
  }

  const oldStatus = payment.status;
  const updated = await paymentsRepo.updatePaymentStatus(
    id,
    input.status,
    input.stellarTxHash,
    organizationId
  );
  if (!updated && organizationId) {
    throw new AppError(404, 'Settlement not found', ErrorCodes.PAYMENT_NOT_FOUND);
  }
  if (!updated) {
    throw new AppError(500, 'Failed to update payment status', ErrorCodes.INTERNAL_ERROR);
  }

  const settlementPayload: SettlementStatusPayload = {
    paymentId: updated._id.toString(),
    shipmentId: updated.shipmentId.toString(),
    oldStatus,
    newStatus: updated.status,
    amount: updated.amount,
    ...(updated.stellarTxHash && { txHash: updated.stellarTxHash }),
    timestamp: new Date().toISOString(),
  };
  emitPaymentStatusChange(updated.shipmentId.toString(), settlementPayload);

  return augmentPayment(updated);
}

/**
 * Retrieves a payment linked to a shipment.
 * @param {string} shipmentId - Shipment ObjectId.
 * @returns {Promise<unknown>} Payment record or null.
 */
export async function getPaymentByShipmentService(shipmentId: string) {
  return paymentsRepo.getPaymentByShipmentId(shipmentId);
}

/**
 * Releases a payment by marking it released and attaching Stellar transaction metadata.
 * @param {string} paymentId - Payment ObjectId.
 * @param {string} stellarTxHash - Stellar transaction hash.
 * @param {string=} actorUserId - Optional user who triggered the release.
 * @returns {Promise<unknown>} Updated payment document.
 */
export async function releasePaymentService(
  paymentId: string,
  stellarTxHash: string,
  actorUserId?: string
) {
  const payment = await paymentsRepo.getPaymentById(paymentId);
  if (!payment) {
    throw new AppError(404, 'Settlement not found', ErrorCodes.PAYMENT_NOT_FOUND);
  }
  // P14-08 — a cancelled/refunded escrow is final: never release it later.
  const shipment = await Shipment.findById(payment.shipmentId.toString()).lean<{
    status: ShipmentStatus;
  }>();
  if (
    payment.status === PaymentStatus.REFUNDED ||
    payment.status === PaymentStatus.RELEASED ||
    shipment?.status === ShipmentStatus.CANCELLED
  ) {
    throw new AppError(
      409,
      'Escrow is already released or refunded',
      ErrorCodes.PAYMENTS_ESCROW_FINAL
    );
  }

  const updated = await updatePaymentStatusService(paymentId, {
    status: PaymentStatus.RELEASED,
    stellarTxHash,
  });

  auditLog({
    userId: actorUserId ?? 'system',
    action: 'SETTLEMENT_RELEASED',
    resourceId: paymentId,
    timestamp: new Date(),
    metadata: { stellarTxHash },
  });

  return updated;
}

/**
 * Transitions a settlement to DISPUTED status, recording dispute metadata.
 * Only ADMIN/MANAGER should be permitted to call this (enforced at route level).
 * @param {string} id - Settlement ObjectId.
 * @param {DisputeSettlementInput} input - Dispute reason and optional notes.
 * @param {string} organizationId - Authenticated caller's organization.
 * @param {string} [actorUserId] - Authenticated actor for audit logging.
 * @returns {Promise<IPayment>} Updated settlement document.
 * @throws {AppError} 404 when settlement is missing or outside the organization.
 */
export async function disputeSettlementService(
  id: string,
  input: DisputeSettlementInput,
  organizationId: string,
  actorUserId?: string
) {
  const payment = await paymentsRepo.getPaymentById(id, organizationId);
  if (!payment) {
    throw new AppError(404, 'Settlement not found', ErrorCodes.PAYMENT_NOT_FOUND);
  }

  // #1036 — raise_dispute is called on-chain with a required reason hash; the
  // contract remains authoritative (its rejections surface unmapped).
  const shipmentId = payment.shipmentId.toString();
  const reasonHash = generateDataHash({ reason: input.reason });
  const receipt = await getChainAdapter().raiseDispute({
    caller: getChainActorAddress(),
    shipment_id: shipmentId,
    reason_hash: reasonHash,
  });

  const updated = await paymentsRepo.disputePayment(
    id,
    input.reason,
    input.notes,
    {
      reasonHash,
      txHash: receipt.txHash,
    },
    organizationId
  );
  if (!updated) {
    throw new AppError(404, 'Settlement not found', ErrorCodes.PAYMENT_NOT_FOUND);
  }

  auditLog({
    userId: actorUserId ?? 'system',
    action: 'DISPUTE_OPENED',
    resourceId: id,
    timestamp: new Date(),
    metadata: { reasonHash, txHash: receipt.txHash },
  });

  const settlementPayload: SettlementStatusPayload = {
    paymentId: updated._id.toString(),
    shipmentId: updated.shipmentId.toString(),
    oldStatus: payment.status,
    newStatus: updated.status,
    amount: updated.amount,
    ...(updated.stellarTxHash && { txHash: updated.stellarTxHash }),
    timestamp: new Date().toISOString(),
  };
  emitPaymentStatusChange(updated.shipmentId.toString(), settlementPayload);

  return augmentPayment(updated);
}

/**
 * P14-08 / #1032 — submit `refund_escrow` for a cancelled shipment. The payment
 * status is deliberately NOT changed here: it becomes REFUNDED only when the
 * `escrow_refunded` event is reconciled by {@link reconcileEscrowRefundService}.
 */
export async function requestEscrowRefundService(
  paymentId: string,
  input: { caller: string; shipmentId: string; actorUserId?: string }
) {
  const payment = await paymentsRepo.getPaymentById(paymentId);
  if (!payment) {
    throw new AppError(404, 'Settlement not found', ErrorCodes.PAYMENT_NOT_FOUND);
  }
  if (payment.status === PaymentStatus.RELEASED || payment.status === PaymentStatus.REFUNDED) {
    throw new AppError(
      409,
      'Escrow is already released or refunded',
      ErrorCodes.PAYMENTS_ESCROW_FINAL
    );
  }
  const shipment = await Shipment.findById(payment.shipmentId.toString()).lean<{
    status: ShipmentStatus;
  }>();
  if (shipment?.status !== ShipmentStatus.CANCELLED) {
    throw new AppError(
      409,
      'Escrow can only be refunded for a cancelled shipment',
      ErrorCodes.PAYMENTS_ESCROW_FINAL
    );
  }

  const adapter = getChainAdapter();
  if (!adapter.refundEscrow) {
    throw new AppError(502, 'Chain adapter has no refund method', ErrorCodes.CHAIN_UNKNOWN);
  }
  const receipt = await adapter.refundEscrow({
    caller: input.caller,
    shipment_id: input.shipmentId,
  });

  auditLog({
    userId: input.actorUserId ?? 'system',
    action: 'SETTLEMENT_REFUND_REQUESTED',
    resourceId: paymentId,
    timestamp: new Date(),
    metadata: { txHash: receipt.txHash, shipmentId: input.shipmentId },
  });
  return receipt;
}

/**
 * Reconcile an indexed `escrow_refunded` event into the payment record. The
 * chain amount is authoritative and must match the stored settlement amount;
 * the guarded repo update is a no-op when the escrow was already final.
 */
export async function reconcileEscrowRefundService(input: {
  shipmentId: string;
  amount: string;
  txHash: string;
  actorUserId?: string;
}) {
  const payment = await paymentsRepo.getPaymentByShipmentId(input.shipmentId);
  if (!payment) {
    throw new AppError(404, 'Settlement not found', ErrorCodes.PAYMENT_NOT_FOUND);
  }
  if (amountToStroops(payment.amount) !== BigInt(input.amount)) {
    throw new AppError(
      502,
      'Refund amount does not match the on-chain amount',
      ErrorCodes.CHAIN_INVALID_AMOUNT,
      { stored: payment.amount, chain: input.amount }
    );
  }

  const updated = await paymentsRepo.refundPayment(
    payment._id.toString(),
    input.amount,
    input.txHash
  );
  if (!updated) {
    throw new AppError(
      409,
      'Escrow is already released or refunded',
      ErrorCodes.PAYMENTS_ESCROW_FINAL
    );
  }

  const settlementPayload: SettlementStatusPayload = {
    paymentId: updated._id.toString(),
    shipmentId: updated.shipmentId.toString(),
    oldStatus: payment.status,
    newStatus: updated.status,
    amount: updated.amount,
    txHash: input.txHash,
    timestamp: new Date().toISOString(),
  };
  emitPaymentStatusChange(updated.shipmentId.toString(), settlementPayload);

  auditLog({
    userId: input.actorUserId ?? 'system',
    action: 'SETTLEMENT_REFUNDED',
    resourceId: updated._id.toString(),
    timestamp: new Date(),
    metadata: { txHash: input.txHash, amount: input.amount },
  });
  return augmentPayment(updated);
}

/**
 * Submits `resolve_dispute` on-chain for a disputed settlement (#1036).
 * Deliberately does **not** change the settlement's status/outcome here —
 * that comes only from the indexed `dispute_resolved` event
 * (src/workers/stellar-indexer.worker.ts), so the DB never guesses ahead of
 * the chain.
 *
 * @param {string} id - Settlement ObjectId.
 * @param {ResolveDisputeInput} input - Requested resolution outcome.
 * @param {string} organizationId - Authenticated caller's organization.
 * @param {string} [actorUserId] - Authenticated actor for audit logging.
 * @throws {AppError} 404 when the settlement is missing or outside the organization.
 * @returns {Promise<IPayment>} Settlement with the submitted resolution transaction.
 * @throws {AppError} 409 when the settlement has no open dispute.
 */
export async function resolveSettlementDisputeService(
  id: string,
  input: ResolveDisputeInput,
  organizationId: string,
  actorUserId?: string
) {
  const payment = await paymentsRepo.getPaymentById(id, organizationId);
  if (!payment) {
    throw new AppError(404, 'Settlement not found', ErrorCodes.PAYMENT_NOT_FOUND);
  }
  if (payment.status !== PaymentStatus.DISPUTED) {
    throw new AppError(
      409,
      'Settlement has no open dispute to resolve',
      ErrorCodes.SHIPMENT_INVALID_TRANSITION
    );
  }

  const admin = getChainActorAddress();
  const receipt = await getChainAdapter().resolveDispute({
    admin,
    shipment_id: payment.shipmentId.toString(),
    outcome: input.outcome,
  });

  const updated = await paymentsRepo.submitDisputeResolution(id, receipt.txHash, organizationId);
  if (!updated) {
    throw new AppError(404, 'Settlement not found', ErrorCodes.PAYMENT_NOT_FOUND);
  }

  auditLog({
    userId: actorUserId ?? 'system',
    action: 'DISPUTE_RESOLVED',
    resourceId: id,
    timestamp: new Date(),
    metadata: { outcome: input.outcome, txHash: receipt.txHash },
  });

  return augmentPayment(updated);
}
