/**
 * Startup validation of the signing account (#1003): the key must parse, the
 * account must exist on the configured network, and it must hold enough native
 * balance to pay fees. Only the public key is ever logged or returned.
 */
import { Keypair } from '@stellar/stellar-sdk';

import { logger } from '../../shared/logger/logger.js';
import { redactSecrets } from '../../shared/security/redact.js';

export type SignerCheck =
  | { status: 'ok'; publicKey: string; balanceXlm: number }
  | { status: 'skipped'; reason: string }
  | { status: 'failed'; publicKey?: string; reason: string };

export interface SignerCheckOptions {
  secretKey?: string;
  horizonUrl: string;
  minBalanceXlm: number;
  /** Test seam; defaults to a Horizon `GET /accounts/{id}` via `fetch`. */
  fetchAccount?: (horizonUrl: string, publicKey: string) => Promise<HorizonAccount | null>;
}

export interface HorizonAccount {
  balances: Array<{ asset_type: string; balance: string }>;
}

async function fetchHorizonAccount(
  horizonUrl: string,
  publicKey: string
): Promise<HorizonAccount | null> {
  const res = await fetch(`${horizonUrl.replace(/\/$/, '')}/accounts/${publicKey}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Horizon responded with HTTP ${res.status}`);
  return (await res.json()) as HorizonAccount;
}

export async function checkSigner(options: SignerCheckOptions): Promise<SignerCheck> {
  if (!options.secretKey) {
    return { status: 'skipped', reason: 'STELLAR_SECRET_KEY is not configured' };
  }

  let publicKey: string;
  try {
    publicKey = Keypair.fromSecret(options.secretKey).publicKey();
  } catch {
    // Deliberately no cause: the SDK error can echo the input.
    return { status: 'failed', reason: 'STELLAR_SECRET_KEY is not a valid Stellar secret key' };
  }

  try {
    const account = await (options.fetchAccount ?? fetchHorizonAccount)(
      options.horizonUrl,
      publicKey
    );
    if (!account) {
      return {
        status: 'failed',
        publicKey,
        reason: `Signer account ${publicKey} does not exist on the configured network`,
      };
    }
    const native = account.balances.find(b => b.asset_type === 'native');
    const balanceXlm = native ? Number(native.balance) : 0;
    if (balanceXlm < options.minBalanceXlm) {
      return {
        status: 'failed',
        publicKey,
        reason: `Signer account ${publicKey} holds ${balanceXlm} XLM, below the required ${options.minBalanceXlm} XLM`,
      };
    }
    return { status: 'ok', publicKey, balanceXlm };
  } catch (err) {
    return {
      status: 'failed',
      publicKey,
      reason: redactSecrets(
        `Could not verify signer account: ${err instanceof Error ? err.message : String(err)}`
      ),
    };
  }
}

/** Runs the check and logs the outcome. `failed` is fatal only when `fatal` is true. */
export async function assertSignerReady(
  options: SignerCheckOptions,
  fatal: boolean
): Promise<SignerCheck> {
  const result = await checkSigner(options);
  if (result.status === 'failed') {
    logger.error({ publicKey: result.publicKey, reason: result.reason }, 'Signer check failed');
    if (fatal) throw new Error(`Signer check failed: ${result.reason}`);
  } else {
    logger.info(
      result.status === 'ok'
        ? { publicKey: result.publicKey, balanceXlm: result.balanceXlm }
        : { reason: result.reason },
      `Signer check ${result.status}`
    );
  }
  return result;
}
