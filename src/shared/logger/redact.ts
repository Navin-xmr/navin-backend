const STELLAR_SECRET_PATTERN = /\bS[A-Z2-7]{55}\b/g;

/**
 * Redact any Stellar StrKey secret (`S...`, 56 chars) from strings so secrets
 * never leak into logs or error payloads.
 */
export function redactStellarSecrets(value: string): string {
  return value.replace(STELLAR_SECRET_PATTERN, '[REDACTED_STELLAR_KEY]');
}
