import { describe, expect, it } from 'vitest';
import { printable, printableJson } from './terminal';

describe('printable', () => {
  it('shows escape sequences instead of passing them to the terminal', () => {
    expect(printable('ok \u001b]52;c;cHduZWQ=\u0007 \u009b31m')).toBe('ok \\x1b]52;c;cHduZWQ=\\x07 \\x9b31m');
  });

  it('keeps tabs, newlines and ordinary text', () => {
    expect(printable('a\tb\nc ü 😀')).toBe('a\tb\nc ü 😀');
  });
});

describe('printableJson', () => {
  it('escapes every control character and stays the same JSON', () => {
    const value = { text: 'ok \u001b[31m \u009b31m \u007f\n', plain: 'ü 😀' };

    const json = printableJson(value);

    // eslint-disable-next-line no-control-regex
    expect(json).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
    expect(json).toContain('\\u009b31m \\u007f');
    expect(json).toContain('ü 😀');
    expect(JSON.parse(json)).toEqual(value);
  });
});
