/**
 * Zod schema for environment variable validation.
 *
 * Exported separately from env.ts so that tests can import and exercise
 * the schema without triggering the process.exit(1) side-effect that lives
 * in env.ts.
 */
import { z } from 'zod';
import {
  CHAIN_PREFLIGHT_CHECKS,
  DEFAULT_CHAIN_PREFLIGHT_CHECKS,
  parseChainPreflightChecks,
} from './config/chainPreflight.js';

const EnvShape = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  MONGO_URI: z
    .string()
    .min(1, 'MONGO_URI is required')
    .regex(/^mongodb(\+srv)?:\/\/.+$/, 'MONGO_URI must start with mongodb:// or mongodb+srv://'),
  JWT_SECRET: z.string().trim().min(32, 'JWT_SECRET must be at least 32 characters long'),
  STELLAR_SECRET_KEY: z
    .string()
    .trim()
    .regex(/^S[A-Z2-7]{20,}$/, 'STELLAR_SECRET_KEY must be a valid Stellar secret key')
    .optional(),
  /** Minimum native balance (XLM) the signing account must hold at startup. */
  SIGNER_MIN_BALANCE_XLM: z.coerce.number().nonnegative().default(5),
  STELLAR_WEBHOOK_SECRET: z
    .string()
    .trim()
    .min(16, 'STELLAR_WEBHOOK_SECRET must be at least 16 characters')
    .optional(),
  STELLAR_NETWORK: z.enum(['testnet', 'public']).default('testnet'),
  ALLOWED_ORIGINS: z.string().default(''),
  REDIS_URL: z
    .string()
    .url('REDIS_URL must be a valid URL')
    .refine(value => value.startsWith('redis://') || value.startsWith('rediss://'), {
      message: 'REDIS_URL must start with redis:// or rediss://',
    })
    .default('redis://127.0.0.1:6379'),
  CORS_ORIGIN: z.string().default('*'),

  // SMTP (email)
  SMTP_HOST: z.string().min(1).optional(),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
  SMTP_USER: z.string().min(1).optional(),
  SMTP_PASS: z.string().min(1).optional(),
  SMTP_FROM: z.string().email('SMTP_FROM must be a valid email').optional(),
  SENDGRID_API_KEY: z.string().optional(),

  // Twilio (SMS)
  TWILIO_SID: z.string().min(1).optional(),
  TWILIO_TOKEN: z.string().min(1).optional(),
  TWILIO_FROM: z.string().min(1).optional(),

  // Storage provider (mock, s3, r2, cloudinary)
  STORAGE_PROVIDER: z.enum(['mock', 's3', 'r2', 'cloudinary']).default('mock'),

  // S3 storage
  S3_BUCKET: z.string().min(1).optional(),
  S3_ENDPOINT: z.string().url('S3_ENDPOINT must be a valid URL').optional(),
  S3_ACCESS_KEY: z.string().min(1).optional(),
  S3_SECRET_KEY: z.string().min(1).optional(),
  S3_REGION: z.string().min(1).optional(),

  // Cloudinary storage
  CLOUDINARY_CLOUD_NAME: z.string().min(1).optional(),
  CLOUDINARY_API_KEY: z.string().min(1).optional(),
  CLOUDINARY_API_SECRET: z.string().min(1).optional(),

  // Stellar Horizon / Soroban / Escrow
  // Both are optional overrides — when unset, the URL is derived from STELLAR_NETWORK
  // (see src/config/stellarNetwork.ts).
  HORIZON_URL: z.string().url('HORIZON_URL must be a valid URL').optional(),
  // SOROBAN_ADAPTER selects the chain adapter used for escrow/hash-emit operations.
  //   simulated (default) — in-memory stub; no RPC credentials required.
  //   soroban             — live Soroban RPC; requires SOROBAN_RPC_URL + ESCROW_CONTRACT_ID.
  SOROBAN_ADAPTER: z.enum(['simulated', 'soroban']).default('simulated'),
  SOROBAN_RPC_URL: z.string().url('SOROBAN_RPC_URL must be a valid URL').optional(),
  // #995 — passphrase and deployed contract ids. Network defaults are resolved in
  // src/config/index.ts; explicit values always win over the derived defaults.
  SOROBAN_NETWORK_PASSPHRASE: z.string().min(1).optional(),
  SHIPMENT_CONTRACT_ID: z.string().min(1).optional(),
  TOKEN_CONTRACT_ID: z.string().min(1).optional(),
  NFT_CONTRACT_ID: z.string().min(1).optional(),
  ESCROW_CONTRACT_ID: z.string().min(1).optional(),
  SOROBAN_MAX_RESOURCE_FEE_TESTNET: z.coerce.number().int().positive().safe().default(10_000_000),
  SOROBAN_MAX_RESOURCE_FEE_PUBLIC: z.coerce.number().int().positive().safe().default(1_000_000),
  SOROBAN_MAX_CPU_INSTRUCTIONS: z.coerce.number().int().positive().safe().default(100_000_000),
  SOROBAN_MAX_LEDGER_BYTES: z.coerce.number().int().positive().safe().default(40_000_000),
  SOROBAN_MAX_TRANSACTION_BYTES: z.coerce.number().int().positive().safe().default(100_000),
  CHAIN_WEBHOOK_ENCRYPTION_KEY: z.preprocess(
    value => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    z
      .string()
      .trim()
      .regex(/^[0-9a-fA-F]{64}$/, 'CHAIN_WEBHOOK_ENCRYPTION_KEY must be 64 hex characters')
      .optional()
  ),
  STELLAR_NETWORK_PASSPHRASE: z.string().min(1).optional(),
  // #1058 — ledger confirmation threshold per network for anchored events.
  CHAIN_CONFIRMATIONS_TESTNET: z.coerce.number().int().min(0).max(1000).default(3),
  CHAIN_CONFIRMATIONS_PUBLIC: z.coerce.number().int().min(0).max(1000).default(3),

  // Chain preflight (#1081): read-only checks run before a submission is signed.
  // Off by default because they call contract view functions the deployed contract may
  // not expose yet. CHAIN_PREFLIGHT_CHECKS picks a subset of:
  //   initialized, roles, whitelist, suspension, token_decimals
  CHAIN_PREFLIGHT_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform(value => value === 'true'),
  CHAIN_PREFLIGHT_CHECKS: z
    .string()
    .trim()
    .default(DEFAULT_CHAIN_PREFLIGHT_CHECKS)
    .transform((value, ctx) => {
      const { checks, unknown } = parseChainPreflightChecks(value);
      if (unknown.length > 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `CHAIN_PREFLIGHT_CHECKS has unknown checks: ${unknown.join(', ')}. Allowed: ${CHAIN_PREFLIGHT_CHECKS.join(', ')}`,
        });
        return z.NEVER;
      }
      return checks;
    }),

  // Submission retry (#1078): bounded attempts with exponential backoff for timeouts.
  CHAIN_SUBMIT_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(3),
  CHAIN_SUBMIT_BACKOFF_MS: z.coerce.number().int().min(0).max(60_000).default(500),
  CHAIN_SUBMIT_BACKOFF_MAX_MS: z.coerce.number().int().min(0).max(300_000).default(8_000),

  // Observability
  SENTRY_DSN: z.string().url('SENTRY_DSN must be a valid URL').optional(),

  // Prometheus metrics (#1044). The endpoint is disabled unless METRICS_TOKEN is set.
  METRICS_TOKEN: z
    .string()
    .trim()
    .min(16, 'METRICS_TOKEN must be at least 16 characters')
    .optional(),
  /** Scrape port for worker processes (stellar worker, indexer). Requires METRICS_TOKEN. */
  METRICS_PORT: z.coerce.number().int().min(1).max(65535).optional(),

  // Frontend
  FRONTEND_URL: z.string().url('FRONTEND_URL must be a valid URL').default('http://localhost:3000'),

  // TOTP 2FA — AES-256 encryption key for TOTP secrets stored in MongoDB.
  // Must be exactly 32 bytes (64 hex characters). Generate with:
  //   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
  TOTP_ENCRYPTION_KEY: z
    .string()
    .trim()
    .regex(/^[0-9a-fA-F]{64}$/, 'TOTP_ENCRYPTION_KEY must be exactly 64 hex characters (32 bytes)')
    .optional(),
});

/**
 * Full env schema with cross-field refinements.
 *
 * Rules:
 *  - SOROBAN_ADAPTER=soroban requires both SOROBAN_RPC_URL and ESCROW_CONTRACT_ID.
 *  - SOROBAN_ADAPTER=simulated (default): neither field is required.
 */
export const envSchema = EnvShape.superRefine((data, ctx) => {
  if (data.SOROBAN_ADAPTER === 'soroban') {
    if (!data.SOROBAN_RPC_URL) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['SOROBAN_RPC_URL'],
        message: 'SOROBAN_RPC_URL is required when SOROBAN_ADAPTER=soroban',
      });
    }
    if (!data.ESCROW_CONTRACT_ID) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['ESCROW_CONTRACT_ID'],
        message: 'ESCROW_CONTRACT_ID is required when SOROBAN_ADAPTER=soroban',
      });
    }
    if (!data.STELLAR_NETWORK && !data.STELLAR_NETWORK_PASSPHRASE) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['STELLAR_NETWORK'],
        message:
          'STELLAR_NETWORK or STELLAR_NETWORK_PASSPHRASE is required when SOROBAN_ADAPTER=soroban',
      });
    }
  }
});

export type Env = z.infer<typeof envSchema>;
