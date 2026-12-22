# analytics

**Route prefix:** `/api/analytics`

**Error prefix:** `ERR_ANALYTICS_<DESC>` (register in `src/shared/http/errors.ts`)

**Cross-module deps:**
- `src/modules/shipments/` (data aggregation)
- `src/modules/anomaly/` (anomaly data aggregation)
- `src/modules/payments/` (settlement data aggregation)

**Shared utilities exported:**
- `src/shared/cache/analyticsCache.js` (invalidateAnalyticsPerformanceCache, invalidateAnalyticsSummaryCache)

**Conventions:** See root `AGENTS.md` for all hard rules. Update this file manually if the module's dependencies or patterns change.
