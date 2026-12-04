/**
 * P15-03 / #1003 — Signer key management, overlap-window rotation, startup
 * account validation, and secret redaction in logs/errors.
 */
import { Writable } from 'node:stream';
import { jest, describe, it, expect } from '@jest/globals';
import { Keypair } from '@stellar/stellar-sdk';
import pino from 'pino';

import {
  loadSignerKeyRing,
  getActiveSigningKeys,
  validateSignerAccount,
  sanitizeErrorPayload,
} from '../src/services/chain/signer-keys.js';
import { redactStellarSecrets } from '../src/shared/logger/redact.js';

describe('P15-03 signer key management and rotation', () => {
  const primaryKp = Keypair.random();
  const prevKp = Keypair.random();
  const chanKp = Keypair.random();

  it('loads primary, overlap previous key, and channel accounts without exposing secrets', () => {
    const ring = loadSignerKeyRing({
      STELLAR_SECRET_KEY: primaryKp.secret(),
      STELLAR_PREVIOUS_SECRET_KEY: prevKp.secret(),
      STELLAR_ROTATION_EXPIRES_AT: '2030-01-01T00:00:00.000Z',
      STELLAR_CHANNEL_SECRET_KEYS: chanKp.secret(),
    });

    expect(ring.primary.publicKey()).toBe(primaryKp.publicKey());
    expect(ring.previous?.publicKey()).toBe(prevKp.publicKey());
    expect(ring.channels).toHaveLength(1);
    expect(ring.channels[0].publicKey()).toBe(chanKp.publicKey());

    const activeDuringWindow = getActiveSigningKeys(ring, new Date('2029-01-01T00:00:00.000Z'));
    expect(activeDuringWindow.map(k => k.publicKey())).toEqual([
      primaryKp.publicKey(),
      prevKp.publicKey(),
    ]);

    const activeAfterWindow = getActiveSigningKeys(ring, new Date('2031-01-01T00:00:00.000Z'));
    expect(activeAfterWindow.map(k => k.publicKey())).toEqual([primaryKp.publicKey()]);
  });

  it('throws without leaking secret when key format is invalid', () => {
    const badSecret = 'SINVALIDSECRETKEY123456';
    expect(() => loadSignerKeyRing({ STELLAR_SECRET_KEY: badSecret })).toThrow(
      /Invalid Stellar secret key format/
    );
    try {
      loadSignerKeyRing({ STELLAR_SECRET_KEY: badSecret });
    } catch (err) {
      expect(sanitizeErrorPayload(err).message).not.toContain(badSecret);
    }
  });

  it('validates account existence and minimum XLM balance on startup', async () => {
    const horizon = {
      loadAccount: jest
        .fn<() => Promise<{ balances: Array<{ asset_type: string; balance: string }> }>>()
        .mockResolvedValueOnce({ balances: [{ asset_type: 'native', balance: '10.0000000' }] })
        .mockResolvedValueOnce({ balances: [{ asset_type: 'native', balance: '0.5000000' }] })
        .mockRejectedValueOnce(new Error('404 Not Found')),
    };

    const ok = await validateSignerAccount(horizon, primaryKp.publicKey(), 2);
    expect(ok).toEqual({
      publicKey: primaryKp.publicKey(),
      exists: true,
      balanceXlm: 10,
      sufficient: true,
    });

    const low = await validateSignerAccount(horizon, prevKp.publicKey(), 2);
    expect(low.exists).toBe(true);
    expect(low.sufficient).toBe(false);

    const missing = await validateSignerAccount(horizon, chanKp.publicKey(), 2);
    expect(missing).toEqual({
      publicKey: chanKp.publicKey(),
      exists: false,
      balanceXlm: 0,
      sufficient: false,
    });
  });

  it('redacts Stellar secret keys from logs and error payloads', () => {
    const secret = primaryKp.secret();
    const sanitized = sanitizeErrorPayload(new Error(`Signing failed with key ${secret}`));
    expect(sanitized.message).not.toContain(secret);
    expect(sanitized.message).toContain('[REDACTED_STELLAR_KEY]');

    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _enc, cb) {
        chunks.push(chunk.toString('utf8'));
        cb();
      },
    });

    const testLogger = pino(
      {
        redact: {
          paths: ['secret', 'stellarSecretKey', 'STELLAR_SECRET_KEY'],
          remove: true,
        },
        serializers: {
          err(err: Error) {
            return {
              type: err.name,
              message: redactStellarSecrets(err.message),
            };
          },
        },
      },
      stream
    );

    testLogger.error(
      { stellarSecretKey: secret, err: new Error(`leaked ${secret}`) },
      'signer error'
    );
    const logged = chunks.join('');
    expect(logged).not.toContain(secret);
    expect(logged).toContain('[REDACTED_STELLAR_KEY]');
  });
});
