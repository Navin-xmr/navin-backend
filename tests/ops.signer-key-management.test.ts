/**
 * #1003 — signer key management: the secret never reaches logs or error
 * payloads, file-backed secrets load, and startup validates account + balance.
 */
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Keypair } from '@stellar/stellar-sdk';

import { REDACTED, redactDeep, redactSecrets } from '../src/shared/security/redact.js';
import { checkSigner } from '../src/services/chain/signerCheck.js';
import { loadSecretFiles } from '../src/loadSecretFiles.js';
import { AppError, ErrorCodes } from '../src/shared/http/errors.js';

const keypair = Keypair.random();
const SECRET = keypair.secret();

describe('secret redaction', () => {
  it('scrubs a secret from strings, nested payloads and errors', () => {
    expect(redactSecrets(`failed with ${SECRET}!`)).toBe(`failed with ${REDACTED}!`);
    const out = redactDeep({ a: [{ b: `k=${SECRET}` }], err: new Error(`bad ${SECRET}`) }) as {
      a: Array<{ b: string }>;
      err: Error;
    };
    expect(JSON.stringify(out.a)).not.toContain(SECRET);
    expect(out.err.message).not.toContain(SECRET);
  });

  it('keeps public keys intact', () => {
    expect(redactSecrets(keypair.publicKey())).toBe(keypair.publicKey());
  });

  it('error middleware never returns the secret in message or details', async () => {
    const { errorMiddleware } = await import('../src/shared/http/errorMiddleware.js');
    let body: unknown;
    const res = {
      status: () => res,
      json: (b: unknown) => {
        body = b;
        return res;
      },
    };
    errorMiddleware()(
      new AppError(500, `signing failed for ${SECRET}`, ErrorCodes.CHAIN_UNKNOWN, {
        raw: `seed ${SECRET}`,
      }),
      { method: 'GET', path: '/x' } as never,
      res as never,
      jest.fn()
    );
    expect(JSON.stringify(body)).not.toContain(SECRET);
    expect(JSON.stringify(body)).toContain(REDACTED);
  });

  it('the logger scrubs secrets from messages and bindings', async () => {
    const { logger } = await import('../src/shared/logger/logger.js');
    const lines: string[] = [];
    const spy = jest
      .spyOn(process.stdout, 'write')
      .mockImplementation((chunk: string | Uint8Array) => {
        lines.push(String(chunk));
        return true;
      });
    try {
      logger.error({ detail: `key ${SECRET}`, err: new Error(`x ${SECRET}`) }, `oops ${SECRET}`);
    } finally {
      spy.mockRestore();
    }
    expect(lines.join('')).not.toContain(SECRET);
  });
});

describe('STELLAR_SECRET_KEY_FILE', () => {
  const dir = mkdtempSync(join(tmpdir(), 'signer-'));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('loads the secret from a mounted file when the variable is unset', () => {
    const file = join(dir, 'key');
    writeFileSync(file, `${SECRET}\n`);
    const env: NodeJS.ProcessEnv = { STELLAR_SECRET_KEY_FILE: file };
    loadSecretFiles(env);
    expect(env.STELLAR_SECRET_KEY).toBe(SECRET);
  });

  it('does not override an explicit value and reports an unreadable file without contents', () => {
    const env: NodeJS.ProcessEnv = { STELLAR_SECRET_KEY: 'X', STELLAR_SECRET_KEY_FILE: '/nope' };
    loadSecretFiles(env);
    expect(env.STELLAR_SECRET_KEY).toBe('X');
    expect(() => loadSecretFiles({ STELLAR_SECRET_KEY_FILE: '/nope' })).toThrow(
      /could not be read/
    );
  });
});

describe('startup signer validation', () => {
  const opts = { horizonUrl: 'http://h', minBalanceXlm: 5 };

  it('is skipped without a key', async () => {
    expect((await checkSigner({ ...opts })).status).toBe('skipped');
  });

  it('fails on a malformed key without echoing it', async () => {
    const r = await checkSigner({ ...opts, secretKey: 'SBAD' });
    expect(r.status).toBe('failed');
    expect(JSON.stringify(r)).not.toContain('SBAD');
  });

  it('fails when the account does not exist', async () => {
    const r = await checkSigner({ ...opts, secretKey: SECRET, fetchAccount: async () => null });
    expect(r).toMatchObject({ status: 'failed', publicKey: keypair.publicKey() });
    expect(JSON.stringify(r)).not.toContain(SECRET);
  });

  it('fails below the minimum balance and passes at or above it', async () => {
    const acct = (balance: string) => async () => ({
      balances: [{ asset_type: 'native', balance }],
    });
    expect(
      (await checkSigner({ ...opts, secretKey: SECRET, fetchAccount: acct('4.9') })).status
    ).toBe('failed');
    expect(
      await checkSigner({ ...opts, secretKey: SECRET, fetchAccount: acct('5') })
    ).toMatchObject({
      status: 'ok',
      balanceXlm: 5,
    });
  });

  it('scrubs a secret echoed by the network error', async () => {
    const r = await checkSigner({
      ...opts,
      secretKey: SECRET,
      fetchAccount: async () => {
        throw new Error(`boom ${SECRET}`);
      },
    });
    expect(r.status).toBe('failed');
    expect(JSON.stringify(r)).not.toContain(SECRET);
  });
});
