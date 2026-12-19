/**
 * Escapes all RegExp metacharacters in a user-provided search string so it is
 * matched literally without syntax errors or catastrophic backtracking (ReDoS).
 */
export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
