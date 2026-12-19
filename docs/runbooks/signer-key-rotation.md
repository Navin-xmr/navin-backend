# Signer key management and rotation (#1003)

## Where the key lives

- The signing key is `STELLAR_SECRET_KEY`. It is **never** committed or placed in compose files.
- Preferred: mount it from a secret manager as a file and set `STELLAR_SECRET_KEY_FILE=/run/secrets/stellar_signer`. The file's trimmed contents are used when `STELLAR_SECRET_KEY` is unset.
- Use a separate key and account per environment (`testnet`, `public`); never share a key across them.
- Logs and error responses scrub Stellar secret seeds (`src/shared/security/redact.ts`); public keys are logged freely.

## Startup validation

At boot the API derives the public key, loads the account from Horizon, and checks it exists and holds at least `SIGNER_MIN_BALANCE_XLM` (default 5). Failure is **fatal** when `NODE_ENV=production` and `SOROBAN_ADAPTER=soroban`; otherwise it is logged as an error.

## Rotation without downtime (overlap window)

1. Generate the new keypair and fund the new account above `SIGNER_MIN_BALANCE_XLM`.
2. Grant the new address the same contract roles as the old one (`add_company` / `add_carrier` and carrier whitelist). Both addresses are now authorised — this is the overlap window.
3. Put the new secret in the secret manager and roll the deployment (API and workers). Old and new pods can run side by side because both keys are valid on-chain.
4. Confirm via logs (`Signer check ok` with the new `publicKey`) and a successful anchor.
5. After the overlap window (at least one full outbox retry cycle), revoke the old address's roles and delete the old secret.

Rollback: before step 5, redeploy with the old secret.
