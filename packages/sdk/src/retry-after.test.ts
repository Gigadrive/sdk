import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { retryAfterSeconds } from './retry-after';

describe('retryAfterSeconds', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 30, 12) });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ['20', 20],
    [' 0 ', 0],
    ['Wed, 30 Dec 2026 12:00:20 GMT', 20],
    ['Wed, 30 Dec 2026 11:00:00 GMT', 0],
    ['', undefined],
    ['soon', undefined],
    ['10s', undefined],
    // JavaScript reads these as dates of the year 2001.
    ['1.5', undefined],
    ['-5', undefined],
  ])('reads "%s"', (value, seconds) => {
    expect(retryAfterSeconds(new Headers({ 'retry-after': value }))).toBe(seconds);
  });
});
