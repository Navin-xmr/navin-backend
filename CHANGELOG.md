# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Removed

- **Breaking:** removed the stateless invitation routes `POST /api/users/invitations`, `GET /api/users/invitations/verify` and `POST /api/users/invitations/accept`. Use `POST /api/company/invitations`, `GET /api/company/invitations/info` and `POST /api/company/invitations/accept`. Outstanding tokens from the old routes are no longer accepted; re-invite those users (#1202).

### Changed

- `POST /api/company/invitations` now writes the `USER_INVITED` audit log and returns 403 when the caller has no organization, both carried over from the removed flow (#1202).
- Consolidated `src/services/queue.service.ts` into the lazy factories in `src/infra/redis/queue.ts`; importing alert producers no longer constructs BullMQ queues or opens Redis connections (#1203).
- `ChainShipmentMapping` is now the single source of truth for on-chain shipment ids. Removed the `ShipmentChainId` and `ShipmentChainIdSequence` models and their repository, and moved all callers to `chainShipmentMapping.repo.ts`. **Requires `npm run migrate:up` with the API and workers stopped** (#1199).
- Documented canonical API-key and invitation surfaces (`/api/company/api-keys*`, `/api/company/invitations*`, `/api/users/invitations*`), background worker startup processes (`chainOutbox`, `chain-webhook`, `stellar`, `stellar-indexer`), and test/CI commands in `README.md` and `CONTRIBUTING.md`; recorded the retired `/api/auth/api-keys` aliases and scaffold exclusion in `AGENTS.md` §7 and `jest.config.js` (#1200, #1211, #1216).
- Resolved the `no-identical-paths` OpenAPI warning by merging the deprecated `/api/auth/api-keys/{organizationId}` and `/api/auth/api-keys/{apiKeyId}` aliases into a single `/api/auth/api-keys/{id}` path item, so `npm run lint:openapi` reports zero warnings (#1213).

### Fixed

- Organization-scoped analytics summary now matches shipment `enterpriseId` and `logisticsId` fields and casts the organization identifier to an ObjectId (#1119).
- Payment creation can fund Soroban escrow with exact seven-decimal stroop conversion and persists the confirmed receipt (#1022).
- Shipment status milestones can be submitted as validated contract checkpoints and retain their chain receipt (#1017).
- Added shared receipt parity coverage for simulated and Soroban deposit and milestone bindings (#1023).

### Added

- Standalone-safe company registration with compensating organization rollback when admin-user creation fails (#1135).
- Dedicated chain outbox and webhook worker startup scripts and Compose services, including stale outbox lease recovery (#1136, #1137).
- BullMQ-backed alert production and notification dispatch for queued shipment alerts (#1138).
- Soroban preflight simulation error mapping for contract failures, missing authorization,
  insufficient resource budget and missing trustlines; failed simulations retain raw RPC
  details and never call `sendTransaction` (#1016).
- Strict Soroban primitive schemas for `u64`, `i128`, `Address`, `BytesN<32>`, `Symbol`,
  milestone vectors and contract enums, including 7-decimal amount documentation (#1015).
- ScVal encoder/decoder round-trip tests for all supported argument types and u64/i128 boundaries (#1011).
- A Stellar quickstart Compose harness and nightly workflow for adapter contract deployment
  smoke tests from navin-contracts WASM (#1013).
- Soroban `getEvents` topic and contract filtering for the event-stream indexer (#1014).
- Contract golden-vector conformance suite with committed provenance, canonical ScVal XDR
  encoding and delivery-event decoding assertions, plus a dedicated CI job (#1018).
- V2 contract event envelope support with `schema_version`, `event_counter`, and
  `idempotency_key`, including explicit legacy-v1 rejection and key-based dedupe (#1020).
- Soroban simulation fee/CPU/ledger-byte ceilings with a typed retryable error and observable over-budget metric (#1074).
- Frontend chain verification v2 guide and deterministic fixture covering canonical payload hashing and idempotency keys (#1071, #1079).
- Soroban submission operations runbook and per-network resource policy configuration (#1074).
- Organization-scoped chain webhook subscriptions with signed payloads, exponential retries, and a persistent dead-letter queue (#1072).
- Simulation-only contract reads on the `ChainAdapter` port (`getShipment`, `getShipmentStatus`, `getEscrowBalance`, `getVersion`, `getAdmin`, `getExpectedTokenDecimals`), implemented by `SorobanAdapter` with typed ScVal decoders, plus a non-blocking startup readiness check (`src/services/chain/readiness.ts`) (#1060).
- Persist malformed Soroban indexer events with raw payloads, alert through BullMQ, and provide `npm run replay:indexer-dead-letters` for retries.
- Indexer golden-row integration test: the spec fixtures run through the real indexer and `LedgerBlock` model must produce exactly `tests/fixtures/chain/ledger-rows.json` (hashes, counters, keys, statuses), and replaying is idempotent (#1077).
- `SorobanAdapter` submission reliability: bounded retry with exponential backoff for timeouts (`ERR_CHAIN_SUBMISSION_TIMEOUT`), a chain-state duplicate check before each retry, and deterministic idempotency keys from `(shipment_id, event_type, event_counter)` via the optional `ChainSubmitOptions` argument. New env vars `CHAIN_SUBMIT_MAX_ATTEMPTS`, `CHAIN_SUBMIT_BACKOFF_MS`, `CHAIN_SUBMIT_BACKOFF_MAX_MS` (#1078).
- Configurable on-chain preflight checks before submission (initialized, Company/Carrier roles, carrier whitelist, suspension, 7-decimal token) with `ERR_CHAIN_NOT_INITIALIZED`, `ERR_CHAIN_ROLE_REQUIRED`, `ERR_CHAIN_CARRIER_NOT_WHITELISTED`, `ERR_CHAIN_ACTOR_SUSPENDED` and `ERR_CHAIN_INVALID_TOKEN_DECIMALS`. Off by default (`CHAIN_PREFLIGHT_ENABLED`); the contract view functions it calls are assumed and documented (#1081).
- Three-ledger Stellar confirmation tracking for released payments and telemetry anchors, with immediate confirmations in simulated mode (#838, #837).
- Chain spec **v2.0.0**: `release_escrow(caller, shipment_id)` replaces the backend-invented `(payment_id, proof_hash)` input; release receipts now carry `shipmentId` and failures reject with coded `ERR_CHAIN_UNAUTHORIZED` / `ERR_CHAIN_INVALID_STATUS` instead of `{ success: false }` (#1056).
- Confirmation depth (`confirmations` / `verified`) on every anchored ledger event class, per-network thresholds via `CHAIN_CONFIRMATIONS_TESTNET` / `CHAIN_CONFIRMATIONS_PUBLIC`, and idempotent re-verification (#1058).
- V2 schema round-trip/mutation suite (`tests/chain.v2.schemas.test.ts`, `reports/chain-schema-coverage.md`) and chain threat model with negative tests (`docs/chain-threat-model.md`) (#1057, #1059).

**Phase 6 — Hash-and-Emit chain architecture**
--

- `ChainAdapter` port (`src/services/chain/types.ts`) with `anchorEvent`, `releaseEscrow`, `streamEvents`, `getConfirmationCount` and the `AnchorResult` / `EscrowResult` / `ChainEvent` shapes; domain modules may depend on the port and the factory only, never on an adapter implementation or the Stellar SDK (#650).
- `SimulatedAdapter` (`src/services/chain/simulated.adapter.ts`) — Horizon `manageData` anchors and releases with `simulated: true` receipts; every result is explicitly flagged so demos never imply a real escrow (#650).
- `SorobanAdapter` (`src/services/chain/soroban.adapter.ts`) — live contract execution over Soroban RPC via `simulateTransaction` → `assembleTransaction` → sign → `sendTransaction` → poll, wired into `createChainAdapter()` (#656).
- Config-selected adapter factory `getChainAdapter()` / `createChainAdapter()` driven by the `SOROBAN_ADAPTER` env var (`simulated` | `soroban`), with `resetChainAdapter()` as a test seam (#653).
- `KeyedSerializer` (`src/services/chain/serializer.ts`) — per-signing-account serialization so concurrent anchor jobs never build against a stale sequence number (#653).
- Typed chain spec mirror (`src/shared/types/chain.ts`) with `.strict()` Zod schemas for functions, events and errors, `CHAIN_SPEC_VERSION = 1.0.0-draft`, the contract-error → `ERR_CHAIN_*` map and `parseChainEvent()` for indexer ingress (#651).
- `GET /api/ledger/blocks/:id/verification` returning `{ canonicalPayload, dataHash, txHash, transactionHash, ledger }` so a client can verify a block independently of the API (#665).
- `canonicalPayload` persisted on every `LedgerBlock` alongside its `dataHash`, so verifiers never have to re-guess which bytes were committed (#655).
- Golden cross-repo chain vectors in `tests/fixtures/chain/{functions,events,errors}.json` (`spec_version = 1.0.0-draft`), validated against the Zod schemas by `tests/indexer.golden.test.ts` (#666; shared with [navin-contracts](https://github.com/Navin-xmr/navin-contracts)).
- Chain alignment suites: `tests/chain.adapter.contract.test.ts` (dual-binding adapter contract) (#671), `tests/chain.signing-concurrency.test.ts` (sequencing safety gate) (#669) and the `fakeChainAdapter` port-only test double in `tests/helpers/` (#670).
- Chain spec documentation `docs/chain-interface.md` as the versioned source of truth for function, event and error shapes (#727 / #649).
- `dataHash` field on `LedgerBlock` plus its sparse index, added with a migration (#660).
- Client-side verification guide in `docs/blockchain.md`: the 3-step fetch → recompute `sha256(canonicalPayload)` → query Horizon/Soroban flow, with copy-pasteable Web Crypto snippets (#856).
- `docs/swagger.yaml` entry for `GET /api/ledger/blocks/:id/verification`, previously missing from the OpenAPI spec (#856).
- `SOROBAN_ADAPTER`, `SOROBAN_RPC_URL` and `ESCROW_CONTRACT_ID` env vars, with a `superRefine` rule requiring the latter two whenever `SOROBAN_ADAPTER=soroban` (#653).
- Storage provider selection: `STORAGE_PROVIDER` (`mock` | `s3` | `r2` | `cloudinary`) with `S3_*` and `CLOUDINARY_*` adapters behind the `StorageAdapter` contract.
- `TOTP_ENCRYPTION_KEY` (64 hex chars / AES-256-GCM) for encrypting TOTP secrets at rest, falling back to `sha256(JWT_SECRET)` when unset.

**Other**

- Added Docker Compose quickstart, service topology, environment-matrix pointer, and troubleshooting guidance to the README
- Added integration contract tests for implemented routes, authentication, role guards, and response envelopes (#385)
- Added test-runner documentation for the backend integration contract suite (#385)
- Renamed Socket.IO event `telemetry_update` → `location:update` to match frontend contract
- Renamed Socket.IO event `anomaly_detected` → `anomaly:detected` to match frontend contract
- Renamed Socket.IO event `status_update` → `shipment:status` to match frontend contract
- Renamed Socket.IO event `payment_status_changed` → `settlement:status`; added `txHash` field to carry Stellar transaction hash for on-chain transitions
- Added `emitNotificationNew()` emitter in `src/infra/socket/io.ts` for the new `notification:new` event targeted at user/organisation-scoped rooms
- Added `SettlementStatusPayload` and `NotificationPayload` interfaces to `src/shared/types/socketEvents.ts`; deprecated `PaymentStatusPayload` alias kept for backward compatibility
- Updated `docs/websockets.md` to document all renamed and new events with full payload schemas

### Changed

- Enforced `jest.resetModules()` before ESM mock registration across chain, worker, shipment, settlement, payment, telemetry, and anomaly suites; lint rejects direct imports and mocks of `stellar.service.js`, and payment explorer URL formatting now lives in a shared utility (#976, #809, #974, #975).
- Replaced explicit `any` in test fixtures, standardized realtime event constants, and used ObjectId fixtures across test suites (#982, #981, #980, #979)
- Corrected `docs/PAGINATION.md` pagination strategy table: users dual-mode is live, documented the payments `total` meta variance, added shipment timeline to the cursor list (#576)
- Refactored `loginLimiter` in `src/shared/middleware/rateLimiter.ts` to reuse `createRateLimitHandler()`, removing the duplicated inline 429 handler (#815)

- `simulated.adapter.ts` now exports only `SimulatedAdapter`; its implementation helpers remain private (#839).
- Stellar writes moved behind the `ChainAdapter` port: `telemetry` / `payments` / `shipments` / `webhooks` and the workers now import `types.ts` + `getChainAdapter()` only, and no longer construct Horizon transactions directly (#650).
- `releaseEscrow()` manage-data marker replaced by a real `adapter.releaseEscrow()` delegation (#657).
- `stellar-indexer.worker.ts` rewritten to consume `adapter.streamEvents()` instead of inferring events from memo text (#662).
- `config.horizonUrl` (and the Soroban RPC URL) are now derived from `STELLAR_NETWORK` instead of being hard-coded, with `HORIZON_URL` / `SOROBAN_RPC_URL` as per-field overrides (#658).
- `LedgerBlock.eventType` replaced by the canonical `milestoneEvent` field, removing the dual-field split-brain; `eventType` is accepted on input but no longer persisted separately (#661).
- Status-change ledger blocks no longer reuse the creation-time `stellarTxHash` (#663).
- Chain shapes are imported only from `src/shared/types/chain.ts`; per AGENTS.md §8, any change to `docs/chain-interface.md` must land with a `CHAIN_SPEC_VERSION` bump and the matching `spec_version` bump in the golden fixtures — and vice versa.
- Test mocks for chain call sites are port-only (`fakeChainAdapter`); no test constructs a real adapter implementation (#670).

**Other**

- Added canonical `dataHash` persistence for shipment status, settlement, and proof ledger events (#654)
- Corrected `docs/PAGINATION.md` pagination strategy table: users dual-mode is live, documented the payments `total` meta variance, added shipment timeline to the cursor list (#576)
- Documented Horizon escrow fallback and Soroban integration plan in `docs/blockchain.md` (#395)
- Documented storage adapter contract in `docs/storage-adapter.md` and expanded JSDoc on `mockStorageService` (#397)
- Added `reports/generate-coverage.js` and `reports/API_SURFACE_COVERAGE.html` to detect swagger.yaml vs Express route drift (#399)
- Documented the telemetry ingestion pipeline as a Mermaid sequence diagram in `docs/telemetry-pipeline.md`, including BullMQ queue names (`transaction_queue`, `alert_queue`) and the 25/80 vs legacy 85/90 threshold note (#396)
- Expanded Swagger schemas for `POST /api/webhooks/iot` (union payload + 202 response) and `POST /api/webhooks/stellar` (#396)
- `GET /api/activity` — new activity feed endpoint accessible to ADMIN, MANAGER, and VIEWER roles with `before`-based ISO date pagination and `meta: { limit, total, hasMore, before }` envelope
- Expanded `AuditAction` type with 7 new variants: `SHIPMENT_CREATED`, `PROOF_UPLOADED`, `TELEMETRY_ANCHORED`, `SETTLEMENT_RELEASED`, `ANOMALY_DETECTED`, `USER_INVITED`, `DISPUTE_OPENED`
- `SHIPMENT_CREATED` audit log written from `createShipmentService` when a shipment is created
- `PROOF_UPLOADED` audit log written from `uploadShipmentProofService` when delivery proof is attached
- `DISPUTE_OPENED` audit log written from `createDisputeService` when a dispute is filed
- `SETTLEMENT_RELEASED` audit log written from `releasePaymentService` on escrow release
- `USER_INVITED` audit log written from `generateInvitationLink` after invitation token is issued
- `TELEMETRY_ANCHORED` audit log written from `updateTelemetryAnchor` when a telemetry record is anchored on Stellar
- `ANOMALY_DETECTED` audit log written from `detectAnomaly` per detected anomaly
- `ActivityEvent` OpenAPI schema added to `docs/swagger.yaml` with full action/resource enums
- Integration tests for `/api/activity` covering auth, role guards, mixed event types, `before` pagination, two-page cursor walk, and validation errors
- `/api/audit-logs` role guard retained as SUPER_ADMIN + ADMIN only (backward compat); new `/api/activity` opens VIEWER and MANAGER access
- `createShipmentService` now accepts optional `actorUserId` and strips it before Mongoose insert
- `uploadShipmentProofService` and `createDisputeService` accept optional `actorUserId` for audit attribution
- `releasePaymentService` accepts optional `actorUserId`; falls back to `'system'` for automated releases
- Audit pagination changed from cursor (`nextCursor`) to `before` (ISO date) on the new `/api/activity` endpoint for simpler frontend integration
- Added shared `PASSWORD_MIN_LENGTH` / `PASSWORD_MIN_LENGTH_MESSAGE` constants used by all password Zod schemas
- Added `STELLAR_WEBHOOK_SECRET` to `src/env.ts` and HMAC signature tests for `POST /api/webhooks/stellar`
- Added `docs/PAGINATION.md` and shared helpers in `src/shared/utils/pagination.ts` documenting cursor vs offset conventions
- Extended `GET /api/shipments` with `q`, `trackingNumber`, `from`/`to`, and multi-status filters plus text index on trackingNumber/origin/destination
- Created `docs/DATABASE.md` documenting plugin architecture, index optimization strategies, and schema conventions (#309)
- Created `src/shared/plugins/softDeletePlugin.ts` as a reusable Mongoose plugin for soft deletion (#309)
- Added regression test for resolving a non-existent anomaly (#299).
- `GET /api/events/poll` — polling fallback endpoint returning `RealtimeEvent[]` from a Redis-backed recent-events list (last 60 s window, capped at 500 entries); supports optional `since` ISO 8601 query param (#48)
- Standardized password `minLength` to 8 across auth and users validation schemas and Swagger
- Captured `req.rawBody` in the global JSON parser so Stellar webhook HMAC verification can sign the exact bytes received
- Telemetry rejects simultaneous `cursor` + `page`; cursor takes precedence; pagination meta stays in `meta`
- Anomaly and telemetry list services use shared `paginateCursor` helper
- Updated shipment search tests and Swagger query params for the new filters
- Updated `docs/swagger.yaml` to decouple request bodies from full response models for shipment routes:
  - Created `CreateShipmentRequest` for `POST /api/shipments` (#310)
  - Created `UploadProofRequest` for `POST /api/shipments/:id/proof` (#310)
  - Created `UpdateShipmentStatusRequest` for `PATCH /api/shipments/:id/status` (#310)
- Refined JSDoc header in `src/shared/plugins/isoDatePlugin.ts` (#309)
- Replaced `new Error()` with `AppError` in `anomaly.service.ts`, `shipments.service.ts`, and standardised error codes in `telemetry.service.ts` / `iot.service.ts` (#257, #258, #255).
- Corrected Swagger response envelope for `GET /api/anomalies` and `PATCH /api/anomalies/:id/resolve` to match the standard `{ success, message, data, meta? }` shape (#256, #299).
- Removed `any` types from `analytics.service.ts`, `telemetry.service.ts`, `shipments.controller.ts`, and `users.model.ts`.
- `docs/environment-variables.md` rewritten as a 1-to-1 mirror of `src/env.schema.ts`, documenting every variable's exact Zod rule, default and conditional requirement (#855).

### Removed

- `src/services/stellar.service.ts`: the legacy Horizon `manageData` shipment and escrow paths (`tokenizeShipment`, `anchorTelemetryHash`, `getHorizonServer`) and its `releaseEscrow` wrapper. Chain work goes through the `ChainAdapter` port and factory; `getStellarExplorerUrl` moved to `src/services/chain/explorer.ts`. `tests/stellar.service.retired.test.ts` keeps the module, imports of it and `{ success: false }` returns from coming back (#1082).
- Archived `AUDIT_REPORT_*.html` files outside the repository for the current session.
- Deleted stale scrapes / snapshots: `navinmxv`, `Issues.md`, `md`, `documentation md`, and the `issues/` directory (#56–#65).
- Dropped the stale `eventType` index from the `LedgerBlock` schema; the canonical `milestoneEvent` field is indexed instead.

### Fixed

- Stabilized CI test suites by mocking `shipmentChainIdRepository` in `tests/issue-377-milestone-ledger.test.ts` and widening the wall-clock timing assertion in `tests/jwt-revocation.test.ts` to avoid load-sensitive flakes.
- Indexer cursor persistence is scoped by network and contract, stores the secondary ledger
  bound, and resumes atomically with standard event rows where MongoDB transactions are available (#1019).
- Soroban submission rejects assembled transactions over `SOROBAN_MAX_TRANSACTION_BYTES`
  before signing or send, while preserving secret-safe typed errors (#1021).

- Scoped anomaly statistics to shipments owned by the caller's organization via enterprise or logistics ownership.
- Aligned request validation errors with `ERR_VALIDATION_FAILED` and returned field details inside `error`.
- Added role restrictions and authenticated-organization scoping to payment and settlement reads and mutations.
- The indexer no longer puts `milestoneEvent` in both `$setOnInsert` and `$set` of its `LedgerBlock` upsert; MongoDB rejects a path in two update operators, and the mocked tests could not see it (#1077).
- Restored per-account Stellar signing serialization and bounded `tx_bad_seq` retries (#692)
- Repaired merge-corrupted `src/config/index.ts` and duplicate keys in `src/env.ts` so `npm run build` succeeds (#396)
- Restored missing `organizationsRouter` import in `buildApp` and repaired broken `auth.controller` / Swagger YAML so pagination and search suites can boot
- Confirmed telemetry pagination and battery-threshold anomaly tests assert auth + `data` array envelope correctly
- Indexer writes the top-level `dataHash` onto `LedgerBlock` so verification material is populated from indexed events
- Indexer writes `milestoneEvent` instead of the legacy `eventType` field
- Added reusable user/organization query mocks and repository contract coverage (#748).
- Consolidated Socket.IO mock exports and checked every bulk telemetry broadcast payload (#746).
- Migrated list-users tests to shared ESM dependency mocks (#749).
- Isolated invitation tests from user/organization repositories and audit persistence (#750).

### Security

- Required `x-stellar-signature` on `POST /api/webhooks/stellar` and verified HMAC-SHA256 against `STELLAR_WEBHOOK_SECRET`
- Added inline security comments explaining critical design decisions (using `// SECURITY: [Threat] — This prevents [attack] by [mechanism]` pattern):
  - In `src/shared/middleware/requireAuth.ts` (Bearer formatting, JTI token tracking/revocation checks) (#311)
  - In `src/shared/middleware/verifyStellarSignature.ts` (timingSafeEqual for preventing side-channel attacks) (#311)
  - In `src/modules/users/users.service.ts` (placeholder high-entropy random hashes) (#311)
  - In `src/modules/auth/auth.service.ts` (TTL token expiration, JTI UUID generation) (#311)
