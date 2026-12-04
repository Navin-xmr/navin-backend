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
import { amountToStroops, decimalToStroops } from './payments.reconciliation.js';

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
  const payment = await paymentsRepo.createPayment({
    shipmentId: input.shipmentId,
    organizationId: input.organizationId,
    amount: input.amount,
    token,
    tokenType: token,
    payerAddress: input.payerAddress,
    payeeAddress: input.payeeAddress,
    status: input.status || PaymentStatus.PENDING,
  });

  return augmentPayment(payment);
}

/**
 * Retrieves a payment by its identifier.
 * @param {string} id - Payment ObjectId.
 * @returns {Promise<unknown>} Payment record.
 * @throws {AppError} When the payment is not found.
 */
export async function getPaymentByIdService(id: string) {
  const payment = await paymentsRepo.getPaymentById(id);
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
 * Updates the status of an existing payment.
 * @param {string} id - Payment ObjectId.
 * @param {UpdatePaymentStatusInput} input - Status update fields.
 * @returns {Promise<unknown>} Updated payment document.
 * @throws {AppError} When the payment is missing or update fails.
 */
export async function updatePaymentStatusService(id: string, input: UpdatePaymentStatusInput) {
  const payment = await paymentsRepo.getPaymentById(id);
  if (!payment) {
    throw new AppError(404, 'Settlement not found', ErrorCodes.PAYMENT_NOT_FOUND);
  }

  const oldStatus = payment.status;
  const updated = await paymentsRepo.updatePaymentStatus(id, input.status, input.stellarTxHash);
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
 * @returns {Promise<unknown>} Updated settlement document.
 * @throws {AppError} 404 when settlement not found.
 */
export async function disputeSettlementService(
  id: string,
  input: DisputeSettlementInput,
  actorUserId?: string
) {
  const payment = await paymentsRepo.getPaymentById(id);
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

  const updated = await paymentsRepo.disputePayment(id, input.reason, input.notes, {
    reasonHash,
    txHash: receipt.txHash,
  });
  if (!updated) {
    throw new AppError(500, 'Failed to dispute settlement', ErrorCodes.INTERNAL_ERROR);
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
 */
export async function resolveSettlementDisputeService(
  id: string,
  input: ResolveDisputeInput,
  actorUserId?: string
) {
  const payment = await paymentsRepo.getPaymentById(id);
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

  const updated = await paymentsRepo.submitDisputeResolution(id, receipt.txHash);
  if (!updated) {
    throw new AppError(500, 'Failed to record dispute resolution', ErrorCodes.INTERNAL_ERROR);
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

function mapDepositEscrowError(err: unknown): never {
  if (err instanceof AppError) {
    throw err;
  }
  const message = err instanceof Error ? err.message : String(err);
  if (message.includes('EscrowLocked')) {
    throw new AppError(409, 'Chain contract error: EscrowLocked', ErrorCodes.CHAIN_ESCROW_LOCKED);
  }
  if (message.includes('InsufficientFunds')) {
    throw new AppError(
      422,
      'Chain contract error: InsufficientFunds',
      ErrorCodes.CHAIN_INSUFFICIENT_FUNDS
    );
  }
  throw err;
}

/**
 * P14-06 / #1022 — deposit escrow on-chain via `deposit_escrow(from, shipment_id, amount)`.
 * Enforces exact 7-decimal stroop conversion with no floats, and deliberately leaves
 * the payment status unchanged until chain confirmation (`reconcileEscrowDepositService`).
 */
export async function depositEscrowService(
  paymentId: string,
  input: { from: string; shipmentId: string; amount?: number | string; actorUserId?: string }
) {
  const payment = await paymentsRepo.getPaymentById(paymentId);
  if (!payment) {
    throw new AppError(404, 'Settlement not found', ErrorCodes.PAYMENT_NOT_FOUND);
  }
  if (payment.status === PaymentStatus.ESCROWED) {
    throw new AppError(
      409,
      'Escrow is already locked for this payment',
      ErrorCodes.CHAIN_ESCROW_LOCKED
    );
  }
  if (payment.status === PaymentStatus.RELEASED || payment.status === PaymentStatus.REFUNDED) {
    throw new AppError(
      409,
      'Escrow is already released or refunded',
      ErrorCodes.PAYMENTS_ESCROW_FINAL
    );
  }

  const stroops = decimalToStroops(input.amount ?? payment.amount);
  const adapter = getChainAdapter();
  if (!adapter.depositEscrow) {
    throw new AppError(502, 'Chain adapter has no deposit method', ErrorCodes.CHAIN_UNKNOWN);
  }

  let receipt;
  try {
    receipt = await adapter.depositEscrow({
      from: input.from,
      shipment_id: input.shipmentId,
      amount: stroops.toString(),
    });
  } catch (err) {
    mapDepositEscrowError(err);
  }

  auditLog({
    userId: input.actorUserId ?? 'system',
    action: 'SETTLEMENT_ESCROW_DEPOSIT_SUBMITTED',
    resourceId: paymentId,
    timestamp: new Date(),
    metadata: {
      txHash: receipt.txHash,
      shipmentId: input.shipmentId,
      amountStroops: stroops.toString(),
    },
  });

  return receipt;
}

/**
 * Reconcile a confirmed `deposit_escrow` / `esc_init` chain event into the payment record.
 * Transitions payment status to `ESCROWED` only after verifying exact stroop match.
 */
export async function reconcileEscrowDepositService(input: {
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
      'Deposit amount does not match the on-chain amount',
      ErrorCodes.CHAIN_INVALID_AMOUNT,
      { stored: payment.amount, chain: input.amount }
    );
  }

  const updated = await updatePaymentStatusService(payment._id.toString(), {
    status: PaymentStatus.ESCROWED,
    stellarTxHash: input.txHash,
  });

  auditLog({
    userId: input.actorUserId ?? 'system',
    action: 'SETTLEMENT_ESCROWED',
    resourceId: payment._id.toString(),
    timestamp: new Date(),
    metadata: { txHash: input.txHash, amount: input.amount },
  });

  return updated;
}
