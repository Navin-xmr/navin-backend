/**
 * Secret scrubbing for anything that leaves the process (logs, error payloads).
 * Matches Stellar secret seeds (`S` + 55 base32 chars) wherever they appear in a
 * string, so a signer key cannot leak through an exception message or a nested
 * payload even if some code path interpolates it by mistake.
 */
const STELLAR_SECRET_PATTERN = /\bS[A-Z2-7]{55}\b/g;

export const REDACTED = '[REDACTED]';

const MAX_DEPTH = 8;

export function redactSecrets(text: string): string {
  return text.replace(STELLAR_SECRET_PATTERN, REDACTED);
}

/** Deep copy of `value` with every Stellar secret in any string replaced. */
export function redactDeep(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return redactSecrets(value);
  if (value === null || typeof value !== 'object' || depth >= MAX_DEPTH) return value;
  if (value instanceof Error) {
    const copy = new Error(redactSecrets(value.message));
    copy.name = value.name;
    if (value.stack) copy.stack = redactSecrets(value.stack);
    return copy;
  }
  if (Array.isArray(value)) return value.map(item => redactDeep(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] = redactDeep(item, depth + 1);
  }
  return out;
}
