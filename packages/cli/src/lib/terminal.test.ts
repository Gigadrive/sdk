import { describe, expect, it } from 'vitest';
import { printable } from './terminal';

describe('printable', () => {
  it('shows escape sequences instead of passing them to the terminal', () => {
    expect(printable('ok \u001b]52;c;cHduZWQ=\u0007 \u009b31m')).toBe('ok \\x1b]52;c;cHduZWQ=\\x07 \\x9b31m');
  });

  it('keeps tabs, newlines and ordinary text', () => {
    expect(printable('a\tb\nc ü 😀')).toBe('a\tb\nc ü 😀');
  });
});
