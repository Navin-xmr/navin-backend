import { Router } from 'express';
import { validateRequest } from '../../shared/validation/validate.js';
import {
  CreatePaymentBodySchema,
  UpdatePaymentStatusBodySchema,
  PaymentIdParamSchema,
  GetPaymentsQuerySchema,
  DisputeSettlementBodySchema,
  ResolveDisputeBodySchema,
} from './payments.validation.js';
import {
  createPaymentController,
  getPaymentController,
  getPaymentsController,
  updatePaymentStatusController,
  getSettlementByIdController,
  disputeSettlementController,
  resolveDisputeController,
  getSettlementSummaryController,
} from './payments.controller.js';
import { requireAuth } from '../../shared/middleware/requireAuth.js';
import { UserRole } from '../../shared/constants/index.js';
import { requireRole } from '../../shared/middleware/requireRole.js';
import { idempotency } from '../../shared/middleware/idempotency.js';
import { asyncHandler } from '../../shared/http/asyncHandler.js';
import { z } from 'zod';

export const paymentsRouter = Router();

/**
 * Route-role metadata consumed by the RBAC integration matrix.
 * The same router is mounted at both /api/payments and /api/settlements.
 */
export const routeRoles = {
  'GET /api/payments': [UserRole.ADMIN, UserRole.MANAGER, UserRole.VIEWER],
  'GET /api/payments/summary': [UserRole.ADMIN, UserRole.MANAGER, UserRole.VIEWER],
  'POST /api/payments': [UserRole.ADMIN, UserRole.SUPER_ADMIN],
  'GET /api/payments/:id': [UserRole.ADMIN, UserRole.MANAGER, UserRole.VIEWER],
  'PATCH /api/payments/:id/status': [UserRole.ADMIN, UserRole.SUPER_ADMIN],
  'POST /api/payments/:id/dispute': [UserRole.ADMIN, UserRole.MANAGER],
  'POST /api/payments/:id/dispute/resolve': [UserRole.ADMIN, UserRole.MANAGER],
} as const;

const SummaryQuerySchema = z.object({
  period: z.enum(['week', 'month', 'quarter']).optional().default('week'),
});

// Require authentication for all payment/settlement routes
paymentsRouter.use(requireAuth);

// GET /summary — must be declared before /:id so Express doesn't swallow "summary" as an id
paymentsRouter.get(
  '/summary',
  requireRole(...routeRoles['GET /api/payments/summary']),
  validateRequest({ query: SummaryQuerySchema }),
  asyncHandler(getSettlementSummaryController)
);

paymentsRouter.post(
  '/',
  requireRole(...routeRoles['POST /api/payments']),
  idempotency(),
  validateRequest({ body: CreatePaymentBodySchema }),
  asyncHandler(createPaymentController)
);

paymentsRouter.get(
  '/',
  requireRole(...routeRoles['GET /api/payments']),
  validateRequest({ query: GetPaymentsQuerySchema }),
  asyncHandler(getPaymentsController)
);

paymentsRouter.get(
  '/:id',
  requireRole(...routeRoles['GET /api/payments/:id']),
  validateRequest({ params: PaymentIdParamSchema }),
  asyncHandler(getSettlementByIdController)
);

paymentsRouter.patch(
  '/:id/status',
  requireRole(...routeRoles['PATCH /api/payments/:id/status']),
  idempotency(),
  validateRequest({ params: PaymentIdParamSchema, body: UpdatePaymentStatusBodySchema }),
  asyncHandler(updatePaymentStatusController)
);

paymentsRouter.post(
  '/:id/dispute',
  requireRole(...routeRoles['POST /api/payments/:id/dispute']),
  validateRequest({ params: PaymentIdParamSchema, body: DisputeSettlementBodySchema }),
  asyncHandler(disputeSettlementController)
);

paymentsRouter.post(
  '/:id/dispute/resolve',
  requireRole(...routeRoles['POST /api/payments/:id/dispute/resolve']),
  validateRequest({ params: PaymentIdParamSchema, body: ResolveDisputeBodySchema }),
  asyncHandler(resolveDisputeController)
);

// Keep the legacy getPaymentController export for backward-compat references
export { getPaymentController };
