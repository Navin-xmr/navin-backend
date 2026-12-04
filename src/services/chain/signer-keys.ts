import { Keypair } from '@stellar/stellar-sdk';
import { AppError, ErrorCodes } from '../../shared/http/errors.js';
import { logger } from '../../shared/logger/logger.js';
import { redactStellarSecrets } from '../../shared/logger/redact.js';

const DEFAULT_MIN_BALANCE_XLM = 2;

export interface SignerKeyRing {
  primary: Keypair;
  previous?: Keypair;
  rotationExpiresAt?: Date;
  channels: Keypair[];
}

export interface SignerAccountStatus {
  publicKey: string;
  exists: boolean;
  balanceXlm: number;
  sufficient: boolean;
}

export interface HorizonAccountLoader {
  loadAccount(publicKey: string): Promise<{
    balances: Array<{ asset_type: string; balance: string }>;
  }>;
}

function parseKeypairSafely(secret: string, label: string): Keypair {
  try {
    return Keypair.fromSecret(secret.trim());
  } catch {
    throw new AppError(
      500,
      `Invalid Stellar secret key format for ${label}`,
      ErrorCodes.CHAIN_UNKNOWN
    );
  }
}

/**
 * Load primary, optional overlap-window previous key, and optional channel
 * accounts from environment variables. Never includes secret material in errors.
 */
export function loadSignerKeyRing(
  env: Record<string, string | undefined> = process.env
): SignerKeyRing {
  const primarySecret = env.STELLAR_SECRET_KEY?.trim();
  if (!primarySecret) {
    throw new AppError(500, 'STELLAR_SECRET_KEY is not configured', ErrorCodes.CHAIN_UNKNOWN);
  }

  const primary = parseKeypairSafely(primarySecret, 'STELLAR_SECRET_KEY');

  let previous: Keypair | undefined;
  const prevSecret = env.STELLAR_PREVIOUS_SECRET_KEY?.trim();
  if (prevSecret) {
    previous = parseKeypairSafely(prevSecret, 'STELLAR_PREVIOUS_SECRET_KEY');
  }

  let rotationExpiresAt: Date | undefined;
  const expiresRaw = env.STELLAR_ROTATION_EXPIRES_AT?.trim();
  if (expiresRaw) {
    const parsedDate = new Date(expiresRaw);
    if (Number.isNaN(parsedDate.getTime())) {
      throw new AppError(
        500,
        'STELLAR_ROTATION_EXPIRES_AT must be a valid ISO timestamp',
        ErrorCodes.CHAIN_UNKNOWN
      );
    }
    rotationExpiresAt = parsedDate;
  }

  const channelsRaw = env.STELLAR_CHANNEL_SECRET_KEYS?.trim();
  const channels = channelsRaw
    ? channelsRaw
        .split(',')
        .map(s => s.trim())
        .filter(Boolean)
        .map((s, idx) => parseKeypairSafely(s, `STELLAR_CHANNEL_SECRET_KEYS[${idx}]`))
    : [];

  return { primary, previous, rotationExpiresAt, channels };
}

/**
 * Return active signing keypairs, including the previous key during an active
 * rotation overlap window.
 */
export function getActiveSigningKeys(ring: SignerKeyRing, now: Date = new Date()): Keypair[] {
  const keys = [ring.primary];
  if (ring.previous) {
    if (!ring.rotationExpiresAt || now.getTime() <= ring.rotationExpiresAt.getTime()) {
      keys.push(ring.previous);
    } else {
      logger.warn(
        {
          previousPublicKey: ring.previous.publicKey(),
          rotationExpiresAt: ring.rotationExpiresAt.toISOString(),
        },
        'Previous signer key overlap window has expired'
      );
    }
  }
  return keys;
}

/**
 * Validate that a signer or channel account exists on Horizon and meets the
 * minimum XLM balance threshold.
 */
export async function validateSignerAccount(
  horizon: HorizonAccountLoader,
  publicKey: string,
  minBalanceXlm: number = DEFAULT_MIN_BALANCE_XLM
): Promise<SignerAccountStatus> {
  try {
    const account = await horizon.loadAccount(publicKey);
    const native = account.balances.find(b => b.asset_type === 'native');
    const balanceXlm = native ? Number.parseFloat(native.balance) : 0;
    const sufficient = Number.isFinite(balanceXlm) && balanceXlm >= minBalanceXlm;

    if (!sufficient) {
      logger.warn(
        { publicKey, balanceXlm, minBalanceXlm },
        'Signer account XLM balance below minimum'
      );
    }

    return { publicKey, exists: true, balanceXlm, sufficient };
  } catch (err) {
    const message = redactStellarSecrets(err instanceof Error ? err.message : String(err));
    logger.error({ publicKey, error: message }, 'Signer account validation failed');
    return { publicKey, exists: false, balanceXlm: 0, sufficient: false };
  }
}

/**
 * Sanitize an arbitrary error into a safe payload with any Stellar secret keys redacted.
 */
export function sanitizeErrorPayload(err: unknown): { message: string; code?: string } {
  const rawMessage = err instanceof Error ? err.message : String(err);
  const code = err instanceof AppError ? err.code : undefined;
  return {
    message: redactStellarSecrets(rawMessage),
    ...(code ? { code } : {}),
  };
}
