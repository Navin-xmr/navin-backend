# ledger

**Route prefix:** `/api/ledger`

**Error prefix:** `ERR_LEDGER_<DESC>` (register in `src/shared/http/errors.ts`)

**Cross-module deps:**
- `src/modules/shipments/`
- `src/modules/payments/` — payment lookup for settlement records

**Conventions:** See root `AGENTS.md` for all hard rules. Update this file manually if the module's dependencies or patterns change.
