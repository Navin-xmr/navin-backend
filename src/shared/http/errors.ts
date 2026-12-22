/**
 * @typedef {string} ErrorCode
 * @description Standard error codes returned by the Navin API.
 * All error responses include a `code` field with one of these values.
 * See docs/ERROR_CODES.md for complete documentation and client handling patterns.
 *
 * Error codes follow the naming convention: ERR_<DOMAIN>_<DESCRIPTION>
 */

/**
 * Registry of all error codes used by the Navin Backend API.
 * Each code maps to a specific error condition and HTTP status.
 *
 * @constant
 * @type {Object<string, string>}
 *
 * @property {string} UNAUTHORIZED - 'ERR_AUTH_INVALID' - Returned with 401 status
 *   Indicates missing, expired, or invalid JWT token.
 *   Clients should redirect to login when receiving this code.
 *
 * @property {string} FORBIDDEN - 'ERR_PERMISSION_DENIED' - Returned with 403 status
 *   Indicates user role lacks permission for the requested operation.
 *   Check user role and ensure appropriate authorization level.
 *
 * @property {string} NOT_FOUND - 'ERR_NOT_FOUND' - Returned with 404 status
 *   Generic error for resource not found (generic).
 *   Check resource ID and verify it exists.
 *
 * @property {string} BAD_REQUEST - 'ERR_BAD_REQUEST' - Returned with 400 status
 *   Indicates malformed request syntax or invalid JSON.
 *   Check request format and JSON structure.
 *
 * @property {string} VALIDATION_ERROR - 'ERR_VALIDATION_FAILED' - Returned with 400 status
 *   Indicates Zod schema validation failure (missing/invalid fields, type mismatches).
 *   Check request body against endpoint schema in Swagger docs.
 *
 * @property {string} INTERNAL_ERROR - 'ERR_INTERNAL_SERVER_ERROR' - Returned with 500 status
 *   Indicates unhandled backend exception.
 *   Implement exponential backoff retry logic. Backend team has been notified.
 *
 * @property {string} SHIPMENT_NOT_FOUND - 'ERR_SHIPMENT_NOT_FOUND' - Returned with 404 status
 *   Specific error indicating shipment resource does not exist.
 *   Verify shipment ID and check if it was deleted.
 *
 * @property {string} PAYMENT_NOT_FOUND - 'ERR_PAYMENT_NOT_FOUND' - Returned with 404 status
 *   Specific error indicating payment resource does not exist.
 *   Verify payment ID and check if it was deleted.
 *
 * @property {string} DUPLICATE_KEY - 'ERR_DUPLICATE_KEY' - Returned with 409 status
 *   Indicates unique constraint violation (e.g., email already registered).
 *   Check for duplicate values in request (e.g., email, API key name).
 */
export const ErrorCodes = {
  UNAUTHORIZED: 'ERR_AUTH_INVALID',
  FORBIDDEN: 'ERR_PERMISSION_DENIED',
  NOT_FOUND: 'ERR_NOT_FOUND',
  BAD_REQUEST: 'ERR_BAD_REQUEST',
  VALIDATION_ERROR: 'ERR_VALIDATION_FAILED',
  INTERNAL_ERROR: 'ERR_INTERNAL_SERVER_ERROR',
  SHIPMENT_NOT_FOUND: 'ERR_SHIPMENT_NOT_FOUND',
  SHIPMENT_INVALID_TRANSITION: 'ERR_SHIPMENT_INVALID_TRANSITION',
  PAYMENT_NOT_FOUND: 'ERR_PAYMENT_NOT_FOUND',
  /** P14-08 #1032 — refund attempted on a released/escalated settlement, or release after refund. */
  PAYMENTS_ESCROW_FINAL: 'ERR_PAYMENTS_ESCROW_FINAL',
  SETTLEMENT_NOT_FOUND: 'ERR_SETTLEMENT_NOT_FOUND',
  SETTLEMENT_ALREADY_DISPUTED: 'ERR_SETTLEMENT_ALREADY_DISPUTED',
  ORGANIZATION_NOT_FOUND: 'ERR_ORGANIZATION_NOT_FOUND',
  TEMPLATE_NOT_FOUND: 'ERR_TEMPLATE_NOT_FOUND',
  DUPLICATE_KEY: 'ERR_DUPLICATE_KEY',
  INVALID_RESET_TOKEN: 'ERR_AUTH_INVALID_RESET_TOKEN',
  INVALID_TRANSITION: 'ERR_SHIPMENT_INVALID_TRANSITION',
  STELLAR_CONFIG: 'ERR_STELLAR_CONFIG',
  STELLAR_INVALID_HASH: 'ERR_STELLAR_INVALID_HASH',
  // Chain spec error taxonomy — mapped from contract errors in src/shared/types/chain.ts
  CHAIN_UNAUTHORIZED: 'ERR_CHAIN_UNAUTHORIZED',
  CHAIN_INVALID_HASH: 'ERR_CHAIN_INVALID_HASH',
  CHAIN_ALREADY_ANCHORED: 'ERR_CHAIN_ALREADY_ANCHORED',
  CHAIN_ESCROW_EXISTS: 'ERR_CHAIN_ESCROW_EXISTS',
  CHAIN_ESCROW_NOT_FOUND: 'ERR_CHAIN_ESCROW_NOT_FOUND',
  CHAIN_ESCROW_ALREADY_RELEASED: 'ERR_CHAIN_ESCROW_ALREADY_RELEASED',
  CHAIN_ESCROW_LOCKED: 'ERR_CHAIN_ESCROW_LOCKED',
  CHAIN_INSUFFICIENT_FUNDS: 'ERR_CHAIN_INSUFFICIENT_FUNDS',
  CHAIN_INVALID_AMOUNT: 'ERR_CHAIN_INVALID_AMOUNT',
  CHAIN_INVALID_PROOF: 'ERR_CHAIN_INVALID_PROOF',
  /** Contract `InvalidStatus` — escrow action attempted in the wrong shipment state. */
  CHAIN_INVALID_STATUS: 'ERR_CHAIN_INVALID_STATUS',
  CHAIN_MISSING_AUTH: 'ERR_CHAIN_MISSING_AUTH',
  CHAIN_INSUFFICIENT_BUDGET: 'ERR_CHAIN_INSUFFICIENT_BUDGET',
  CHAIN_MISSING_TRUSTLINE: 'ERR_CHAIN_MISSING_TRUSTLINE',
  /** Contract `DuplicateAction` — identical (shipment, status, data_hash) inside the idempotency window. */
  CHAIN_DUPLICATE_ACTION: 'ERR_CHAIN_DUPLICATE_ACTION',
  /** Contract `ShipmentNotFound` — no on-chain shipment with that id. */
  CHAIN_SHIPMENT_NOT_FOUND: 'ERR_CHAIN_SHIPMENT_NOT_FOUND',
  /** P11-08 #1030 — a known `NavinError` variant without a dedicated backend code. */
  CHAIN_CONTRACT_REJECTED: 'ERR_CHAIN_CONTRACT_REJECTED',
  CHAIN_UNKNOWN: 'ERR_CHAIN_UNKNOWN',
  CHAIN_INVALID_EVENT: 'ERR_CHAIN_INVALID_EVENT',
  /** P12-06: Transaction execution failed on-chain (distinct from simulation failure). */
  CHAIN_TRANSACTION_FAILED: 'ERR_CHAIN_TRANSACTION_FAILED',
  /** P12-06: Polling for transaction confirmation timed out. */
  CHAIN_TIMEOUT: 'ERR_CHAIN_TIMEOUT',
  /** P12-06: RPC returned TRY_AGAIN_LATER - temporary failure, retry later. */
  CHAIN_TRY_AGAIN_LATER: 'ERR_CHAIN_TRY_AGAIN_LATER',
  // #1035 — real failure classes for the v2.2 surface (role/RBAC, shipments, disputes).
  /** Contract `RoleDenied` — caller lacks the required company/carrier role or whitelist entry. */
  CHAIN_ROLE_DENIED: 'ERR_CHAIN_ROLE_DENIED',
  /** Contract `InvalidTransition` — dispute/shipment action attempted from the wrong state. */
  CHAIN_INVALID_TRANSITION: 'ERR_CHAIN_INVALID_TRANSITION',
  /** Contract `EscrowLocked` — escrow is frozen (e.g. by an open dispute). */
  CHAIN_ESCROW_LOCKED: 'ERR_CHAIN_ESCROW_LOCKED',
  /** Contract `InsufficientFunds` — escrow balance cannot cover the requested action. */
  CHAIN_INSUFFICIENT_FUNDS: 'ERR_CHAIN_INSUFFICIENT_FUNDS',
  /** Contract `ContractPaused` — the contract is paused by an emergency admin switch. */
  CHAIN_CONTRACT_PAUSED: 'ERR_CHAIN_CONTRACT_PAUSED',
  /** Contract `TokenTransferFailed` — the underlying token transfer/mint failed. */
  CHAIN_TOKEN_TRANSFER_FAILED: 'ERR_CHAIN_TOKEN_TRANSFER_FAILED',
  /** Contract `RateLimited` — caller exceeded the contract's rate limit. */
  CHAIN_RATE_LIMITED: 'ERR_CHAIN_RATE_LIMITED',
  /** Contract `CircuitBreakerOpen` — the contract's circuit breaker tripped. */
  CHAIN_CIRCUIT_BREAKER_OPEN: 'ERR_CHAIN_CIRCUIT_BREAKER_OPEN',
  /** Contract `ShipmentFinalized` — shipment already reached a terminal state. */
  CHAIN_SHIPMENT_FINALIZED: 'ERR_CHAIN_SHIPMENT_FINALIZED',
  CHAIN_FEE_BUDGET_EXCEEDED: 'ERR_CHAIN_FEE_BUDGET_EXCEEDED',
  /** P12-06: Assembled transaction exceeds the configured size ceiling. */
  CHAIN_TRANSACTION_TOO_LARGE: 'ERR_CHAIN_TRANSACTION_TOO_LARGE',
  WEBHOOKS_ENCRYPTION_KEY_MISSING: 'ERR_WEBHOOKS_ENCRYPTION_KEY_MISSING',
  WEBHOOKS_INVALID_SECRET: 'ERR_WEBHOOKS_INVALID_SECRET',
  WEBHOOKS_DELIVERY_FAILED: 'ERR_WEBHOOKS_DELIVERY_FAILED',
  WEBHOOKS_ENDPOINT_NOT_PUBLIC: 'ERR_WEBHOOKS_ENDPOINT_NOT_PUBLIC',
  // Submission reliability (#1078)
  CHAIN_SUBMISSION_TIMEOUT: 'ERR_CHAIN_SUBMISSION_TIMEOUT',
  CHAIN_INVALID_IDEMPOTENCY_KEY: 'ERR_CHAIN_INVALID_IDEMPOTENCY_KEY',
  // Preflight checks before submission (#1081)
  CHAIN_NOT_INITIALIZED: 'ERR_CHAIN_NOT_INITIALIZED',
  CHAIN_ROLE_REQUIRED: 'ERR_CHAIN_ROLE_REQUIRED',
  CHAIN_CARRIER_NOT_WHITELISTED: 'ERR_CHAIN_CARRIER_NOT_WHITELISTED',
  CHAIN_ACTOR_SUSPENDED: 'ERR_CHAIN_ACTOR_SUSPENDED',
  CHAIN_INVALID_TOKEN_DECIMALS: 'ERR_CHAIN_INVALID_TOKEN_DECIMALS',
  RATE_LIMIT_EXCEEDED: 'ERR_RATE_LIMIT_EXCEEDED',
  LEDGER_BLOCK_NOT_FOUND: 'ERR_LEDGER_BLOCK_NOT_FOUND',
  /** #1046 — stored canonical payload is not a versioned plain object; block cannot be verified. */
  LEDGER_PAYLOAD_INVALID: 'ERR_LEDGER_PAYLOAD_INVALID',
  FILE_TOO_LARGE: 'ERR_FILE_TOO_LARGE',
  INVALID_MIME_TYPE: 'ERR_INVALID_MIME_TYPE',
  INVALID_DOCUMENT_TYPE: 'ERR_INVALID_DOCUMENT_TYPE',
  PHOTO_LIMIT_EXCEEDED: 'ERR_PHOTO_LIMIT_EXCEEDED',
  EVENTS_POLL_FAILED: 'ERR_EVENTS_POLL_FAILED',
  TOKEN_REVOKED: 'ERR_AUTH_TOKEN_REVOKED',
  /** #1061 — duplicate Idempotency-Key while the original request is still running. */
  IDEMPOTENCY_IN_PROGRESS: 'ERR_IDEMPOTENCY_IN_PROGRESS',
  /** #1061 — Idempotency-Key reused with a different request body. */
  IDEMPOTENCY_KEY_REUSED: 'ERR_IDEMPOTENCY_KEY_REUSED',
  NOTIFICATION_NOT_FOUND: 'ERR_NOTIFICATION_NOT_FOUND',
  /** Twilio credentials are missing in production (503). */
  NOTIFICATIONS_SMS_NOT_CONFIGURED: 'ERR_NOTIFICATIONS_SMS_NOT_CONFIGURED',
  TOTP_INVALID_CODE: 'ERR_AUTH_2FA_INVALID_CODE',
  TOTP_NOT_SETUP: 'ERR_AUTH_2FA_NOT_SETUP',
  TOTP_ALREADY_ENABLED: 'ERR_AUTH_2FA_ALREADY_ENABLED',
  TOTP_NOT_ENABLED: 'ERR_AUTH_2FA_NOT_ENABLED',
  TOTP_INVALID_BACKUP_CODE: 'ERR_AUTH_2FA_INVALID_BACKUP_CODE',
  // #702 — malformed AES-256-GCM TOTP secret payload.
  TOTP_INVALID_SECRET_FORMAT: 'ERR_AUTH_2FA_INVALID_SECRET_FORMAT',
  // #703 — token blocklist received a `jti` that is not a UUID v4.
  TOKEN_INVALID_IDENTIFIER: 'ERR_AUTH_INVALID_TOKEN_IDENTIFIER',
  // #701 — Cloudinary upload/delete rejected or returned no result.
  FILE_UPLOAD_FAILED: 'ERR_FILE_UPLOAD_FAILED',
  FILE_DELETE_FAILED: 'ERR_FILE_DELETE_FAILED',
} as const;

export type ErrorCode = (typeof ErrorCodes)[keyof typeof ErrorCodes];

/**
 * Structured application error class used throughout the Navin backend.
 * All errors thrown by services and controllers should use this class.
 *
 * @class AppError
 * @extends Error
 *
 * @property {number} statusCode - HTTP status code (200-599)
 * @property {string} code - Error code from ErrorCodes registry.
 *   Always matches one of the values in ErrorCodes.
 *   Clients use this to implement programmatic error handling.
 *   See docs/ERROR_CODES.md for complete error code documentation.
 *
 * @example
 * // Throw validation error (400)
 * throw new AppError(400, 'Email is required', ErrorCodes.VALIDATION_ERROR);
 *
 * // Throw not found error (404)
 * throw new AppError(404, 'Shipment not found', ErrorCodes.SHIPMENT_NOT_FOUND);
 *
 * // Throw permission error (403)
 * throw new AppError(403, 'Insufficient permissions', ErrorCodes.FORBIDDEN);
 */
export class AppError extends Error {
  statusCode: number;
  code: string;
  details?: unknown;

  constructor(statusCode: number, message: string, code: string, details?: unknown) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}
