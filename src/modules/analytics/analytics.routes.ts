import { Router } from 'express';

import { validateRequest } from '../../shared/validation/validate.js';
import { requireAuth } from '../../shared/middleware/requireAuth.js';
import { requireRole } from '../../shared/middleware/requireRole.js';
import { asyncHandler } from '../../shared/http/asyncHandler.js';

import { PerformanceQuerySchema, SummaryQuerySchema } from './analytics.validation.js';
import { getPerformanceController, getSummaryController } from './analytics.controller.js';

import { UserRole } from '../../shared/constants/index.js';

export const analyticsRouter = Router();

/**
 * Route-role metadata for the analytics module.
 * Single source of truth — imported by tests/rbac.matrix.test.ts (TODO G6).
 */
export const routeRoles = {
  'GET /api/analytics/performance': [UserRole.ADMIN, UserRole.MANAGER],
} as const;

analyticsRouter.get(
  '/performance',
  requireAuth,
  requireRole(UserRole.ADMIN, UserRole.MANAGER),
  validateRequest({ query: PerformanceQuerySchema }),
  asyncHandler(getPerformanceController)
);

analyticsRouter.get(
  '/summary',
  requireAuth,
  requireRole(UserRole.ADMIN, UserRole.MANAGER, UserRole.SUPER_ADMIN),
  validateRequest({ query: SummaryQuerySchema }),
  asyncHandler(getSummaryController)
);
