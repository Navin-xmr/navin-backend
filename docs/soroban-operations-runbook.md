# Soroban submission operations

## Resource policy

`SorobanAdapter` checks simulation output before assembly or signing. It rejects rather than raises the fee when the minimum resource fee, CPU instructions, or combined ledger disk-read/write bytes exceed a configured ceiling.

| Environment variable               |     Default | Meaning                                                              |
| ---------------------------------- | ----------: | -------------------------------------------------------------------- |
| `SOROBAN_MAX_RESOURCE_FEE_TESTNET` |  `10000000` | Maximum simulated Soroban resource fee on testnet, in stroops        |
| `SOROBAN_MAX_RESOURCE_FEE_PUBLIC`  |   `1000000` | Maximum simulated Soroban resource fee on public network, in stroops |
| `SOROBAN_MAX_CPU_INSTRUCTIONS`     | `100000000` | Maximum CPU instructions per transaction                             |
| `SOROBAN_MAX_TRANSACTION_BYTES`    |   `100000`  | Maximum assembled transaction XDR size before signing/submission      |
| `SOROBAN_MAX_LEDGER_BYTES`         |  `40000000` | Maximum combined ledger disk-read and write bytes                    |

These are conservative defaults, not protocol limits. Tune against observed transaction simulations and the organization's approved spend envelope. Apply the same values to API and worker processes; configuration drift can otherwise produce different submission behavior.

## Contract pause and circuit-breaker incidents

| Signal / condition | Use | Backend behavior |
| --- | --- | --- |
| Planned maintenance, upgrade, or a known external dependency outage | Pause contract writes (and stop queue ingress when a coordinated drain is required). | Synchronous chain operations return `503 ERR_CHAIN_CONTRACT_PAUSED`; API handlers must not report a chain transition as successful. Queued work remains retryable. |
| Unexpected repeated failures or unsafe automated activity | Let the circuit breaker open; do not repeatedly unpause to force writes through. | Submissions fail with `503 ERR_CHAIN_CIRCUIT_BREAKER_OPEN`. BullMQ retries transient job failures with backoff; jobs that exhaust attempts remain failed for inspection/replay. |
| Both are active | Keep the contract paused while diagnosing; reset the breaker only after its cause is understood. | Neither state deletes queued jobs or rolls back already confirmed transactions. |

### Recovery checklist

1. Identify whether the contract is paused, the breaker is open, or both; capture the triggering transaction hashes, error codes, and queue counts.
2. Stop queue ingress / worker submissions only when a controlled drain or upgrade requires it. Do not delete waiting, delayed, or failed jobs.
3. Resolve the incident cause, then have the authorized contract administrator call `unpause`; if the breaker is open, use the contract's authorized reset operation only after its recovery conditions are met.
4. Confirm the contract reports unpaused and the breaker is closed before resuming workers.
5. Replay failed jobs using their original idempotency identity; verify each receipt and reconcile the indexed ledger before declaring recovery complete.
6. Confirm queue depth returns to normal and no proof or shipment remains in a pending/failed anchor state without an operator follow-up.

## Congestion and over-budget submissions

An over-budget attempt throws `503 ERR_CHAIN_FEE_BUDGET_EXCEEDED` before transaction assembly/signing. An assembled transaction above `SOROBAN_MAX_TRANSACTION_BYTES` throws `413 ERR_CHAIN_TRANSACTION_TOO_LARGE` before signing. Neither path silently increases fees or sends a transaction. The existing BullMQ anchor job retries transient failures with exponential backoff; repeated failures remain in BullMQ's failed-job store for inspection. Direct API operations surface the typed error (or log a best-effort chain failure where the shipment service deliberately permits off-chain creation).

Search structured logs for `metric=soroban_submission_over_budget_total`. The record includes the network, exceeded resource categories, and simulated usage. Repeated events indicate congestion, a resource-intensive contract change, or ceilings that need a reviewed adjustment. Do not automatically raise production ceilings in response to congestion.
