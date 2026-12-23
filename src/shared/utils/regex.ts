/**
 * Escapes RegExp metacharacters so the input is matched literally.
 *
 * Use for any user-supplied value that ends up in a `RegExp` or a MongoDB
 * `$regex` filter, to prevent pattern injection and ReDoS.
 *
 * @param {string} input - Raw text to match literally.
 * @returns {string} Text safe to embed in a regular expression.
 */
export function escapeRegex(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
