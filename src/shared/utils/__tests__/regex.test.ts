import { describe, it, expect } from '@jest/globals';
import { escapeRegex } from '../regex.js';

const METACHARACTERS = ['.', '*', '+', '?', '^', '$', '{', '}', '(', ')', '|', '[', ']', '\\'];

describe('escapeRegex', () => {
  it.each(METACHARACTERS)('escapes %s and matches it literally', char => {
    const escaped = escapeRegex(char);

    expect(escaped).toBe(`\\${char}`);
    expect(new RegExp(`^${escaped}$`).test(char)).toBe(true);
    expect(new RegExp(`^${escaped}$`).test('a')).toBe(false);
  });

  it('escapes every occurrence in a mixed string', () => {
    const input = `a${METACHARACTERS.join('b')}c${METACHARACTERS.join('')}`;

    expect(new RegExp(`^${escapeRegex(input)}$`).test(input)).toBe(true);
  });

  it('leaves text without metacharacters unchanged', () => {
    expect(escapeRegex('Warehouse A-1_é/42')).toBe('Warehouse A-1_é/42');
    expect(escapeRegex('')).toBe('');
  });

  it('neutralises wildcard and catastrophic-backtracking patterns', () => {
    expect(new RegExp(escapeRegex('.*'), 'i').test('anything')).toBe(false);
    expect(new RegExp(escapeRegex('(a+)+$'), 'i').test('aaaa')).toBe(false);
  });
});
