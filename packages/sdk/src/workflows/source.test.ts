import { afterEach, describe, expect, it, vi } from 'vitest';

import { captureCallSite, sourceOf } from './source';

const at = (place: string) => sourceOf({ stack: `Error\n    at ${place}` });

afterEach(() => {
  vi.restoreAllMocks();
});

describe('sourceOf', () => {
  it.each([
    ['handler (/app/src/order.ts:12:20)', 'src/order.ts:12'],
    ['/app/src/order.ts:12:20', 'src/order.ts:12'],
    ['async handler (/app/src/order.ts:12:20)', 'src/order.ts:12'],
    ['async /app/src/order.ts:12:20', 'src/order.ts:12'],
    ['file:///app/workflows.js:3:1', 'workflows.js:3'],
    ['Object.handler (/app/app/(shop)/order.ts:12:20)', 'app/(shop)/order.ts:12'],
    ['handler (webpack-internal:///(rsc)/./src/order.ts:7:3)', 'src/order.ts:7'],
    ['handler (webpack://shop/./src/order.ts:7:3)', 'src/order.ts:7'],
    ['handler (webpack://shop/src/order.ts?1a2b:7:3)', 'src/order.ts:7'],
    ['handler (turbopack:///[project]/src/order.ts:7:3)', 'src/order.ts:7'],
    ['handler (C:\\\\code\\\\order.ts:7:3)'.replaceAll('\\\\', '\\'), 'C:/code/order.ts:7'],
    ['handler (/elsewhere/order.ts:7:3)', '/elsewhere/order.ts:7'],
  ])('reads %s', (place, source) => {
    vi.spyOn(process, 'cwd').mockReturnValue('/app');
    expect(at(place)).toBe(source);
  });

  it.each([
    'handler (/app/.next/server/app/api/workflows/route.js:1:48211)',
    'handler (/app/dist/server.js:900:3)',
    'handler (/app/node_modules/shared-steps/index.js:3:1)',
    'handler (node:internal/process/task_queues:95:5)',
    'handler (<anonymous>)',
    'new Promise (<anonymous>:1:1)',
    `handler (/app/${'x'.repeat(600)}.ts:1:1)`,
    'nonsense',
  ])('does not name %s', (place) => {
    vi.spyOn(process, 'cwd').mockReturnValue('/app');
    expect(at(place)).toBeUndefined();
  });

  it('does without a stack', () => {
    expect(sourceOf(undefined)).toBeUndefined();
    expect(sourceOf({})).toBeUndefined();
    // `Error.prepareStackTrace` may return anything.
    expect(sourceOf({ stack: [] as unknown as string })).toBeUndefined();
  });
});

describe('captureCallSite', () => {
  it('names the caller and leaves the stacks of errors as they were', () => {
    const limit = Error.stackTraceLimit;
    const callee = () => captureCallSite(callee);
    expect(sourceOf(callee())).toMatch(/source\.test\.ts:\d+$/);
    expect(Error.stackTraceLimit).toBe(limit);
  });

  it('does without the function of V8', () => {
    const { captureStackTrace } = Error;
    try {
      Object.assign(Error, { captureStackTrace: undefined });
      expect(captureCallSite(() => undefined)).toBeUndefined();
    } finally {
      Object.assign(Error, { captureStackTrace });
    }
  });
});
