# shipments

**Route prefix:** `/api/shipments`

**Error prefix:** `ERR_SHIPMENTS_<DESC>` (register in `src/shared/http/errors.ts`)

**Cross-module deps:**
- `src/modules/payments/` (dispute/settlement hooks)
- `src/modules/ledger/` (block creation on status change)
- `src/services/chain/` — `factory.ts` (`getChainAdapter`) + port types only (escrow release on delivery)

**Shared utilities used:**
- `src/shared/cache/analyticsCache.js` (invalidateAnalyticsPerformanceCache)

**Conventions:** See root `AGENTS.md` for all hard rules. Update this file manually if the module's dependencies or patterns change.
