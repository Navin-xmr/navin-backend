import type { RequestHandler } from 'express';
import { isValidObjectId } from 'mongoose';

import type { PerformanceQuery, SummaryQuery } from './analytics.validation.js';
import { getAnalyticsPerformance, getAnalyticsSummary } from './analytics.service.js';
import { UserRole } from '../../shared/constants/index.js';
import { AppError, ErrorCodes } from '../../shared/http/errors.js';
import { sendResponse } from '../../shared/http/sendResponse.js';

/**
 * Returns performance analytics for the requested date range.
 * Requires auth and ADMIN / MANAGER.
 *
 * @param req.query.startDate - Range start (UTC ISO 8601).
 * @param req.query.endDate - Range end (UTC ISO 8601, must be >= startDate).
 * @param req.query.granularity - Optional bucket size: `daily` | `weekly` | `monthly`.
 * @returns HTTP 200 with envelope `{ success, message, data }` containing the performance dashboard.
 * @throws {AppError} 401 ERR_AUTH_INVALID — when JWT auth fails.
 * @throws {AppError} 403 ERR_PERMISSION_DENIED — when the caller lacks ADMIN / MANAGER.
 * @throws {AppError} 400 VALIDATION_ERROR — when query validation fails.
 */
export const getPerformanceController: RequestHandler = async (req, res) => {
  const query = req.query as unknown as PerformanceQuery;
  const dashboard = await getAnalyticsPerformance(query);
  sendResponse(res, 200, true, 'Analytics retrieved', dashboard);
};

/**
 * Returns KPI summary with 30-day sparklines for dashboard.
 * Aggregates last 60 days of shipments to compute current vs previous 30-day periods.
 * Results are cached for 5 minutes.
 * Requires auth and ADMIN / MANAGER / SUPER_ADMIN. ADMIN and MANAGER are always scoped to the
 * organization in their token.
 *
 * @param req.query.organizationId - Organization override, honored for SUPER_ADMIN only and
 *   ignored for other roles. A SUPER_ADMIN with neither an override nor an organization gets
 *   the summary across all organizations.
 * @returns HTTP 200 with envelope containing KPI summary with sparklines.
 * @throws {AppError} 401 ERR_AUTH_INVALID — when JWT auth fails.
 * @throws {AppError} 403 ERR_PERMISSION_DENIED — when the caller lacks ADMIN / MANAGER / SUPER_ADMIN,
 *   or is not SUPER_ADMIN and has no valid organization.
 */
export const getSummaryController: RequestHandler = async (req, res) => {
  const query = req.query as unknown as SummaryQuery;
  let organizationId = req.user?.organizationId;

  if (req.user?.role === UserRole.SUPER_ADMIN) {
    organizationId = query.organizationId ?? organizationId;
  } else if (!organizationId || !isValidObjectId(organizationId)) {
    // Without an organization the service would aggregate every tenant.
    throw new AppError(403, 'Forbidden: no organization access to analytics', ErrorCodes.FORBIDDEN);
  }

  const summary = await getAnalyticsSummary({ organizationId });
  sendResponse(res, 200, true, 'Summary retrieved', summary);
};
