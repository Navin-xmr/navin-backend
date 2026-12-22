# public-tracking

**Route prefix:** `/api/public/tracking`

**Error prefix:** `ERR_SHIPMENT_<DESC>` via shared errors (see `src/shared/http/errors.ts`).

**Notes:**
- Public (no `requireAuth`); route is rate-limited at the app mount (`strictLimiter`).

**Cross-module deps:**
- `shipments` (model refs / read-only tracking lookup)

**Conventions:** See root `AGENTS.md` for all hard rules. Update this file manually if the module's dependencies or patterns change.
