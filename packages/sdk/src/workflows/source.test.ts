import { execFileSync } from 'node:child_process';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { captureCallSite, sourceOf } from './source';

const assertThrown = () => {
  throw new Error('no');
};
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
    ['file:///app/my%20steps/%23order.js?v=1:3:1', 'my steps/#order.js:3'],
    ['file:///app/bill%3Fpaid.js?v=1:3:1', 'bill?paid.js:3'],
    ['handler (file:///app/100%/order.js:3:1)', '100%/order.js:3'],
    ['handler (file:///C:/code/order.ts:7:3)', 'C:/code/order.ts:7'],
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

  it.each([
    ['throws', () => assertThrown()],
    ['returns the calls themselves', (_error: Error, calls: unknown) => calls],
  ])('does without a stack that an application formats itself and that %s', (_name, prepareStackTrace) => {
    const { prepareStackTrace: before } = Error;
    try {
      Object.assign(Error, { prepareStackTrace });
      const callee = () => captureCallSite(callee);
      expect(sourceOf(callee())).toBeUndefined();
    } finally {
      Object.assign(Error, { prepareStackTrace: before });
    }
  });

  it.each([
    ['is not there', { value: undefined, writable: true }],
    ['cannot be changed', { value: 10, writable: false }],
  ])('leaves a limit alone that %s', (_name, property) => {
    const limit = Error.stackTraceLimit;
    try {
      Object.defineProperty(Error, 'stackTraceLimit', { ...property, configurable: true });
      const callee = () => captureCallSite(callee);
      expect(callee()).toBeUndefined();
      expect(Error.stackTraceLimit).toBe(property.value);
    } finally {
      Object.defineProperty(Error, 'stackTraceLimit', { value: limit, writable: true, configurable: true });
    }
  });

  it('does without a limit that throws', () => {
    const limit = Error.stackTraceLimit;
    try {
      Object.defineProperty(Error, 'stackTraceLimit', { get: assertThrown, configurable: true });
      expect(captureCallSite(() => undefined)).toBeUndefined();
    } finally {
      Object.defineProperty(Error, 'stackTraceLimit', { value: limit, writable: true, configurable: true });
    }
  });

  it('restores the limit of a sealed Error', () => {
    // Sealing the real one could not be undone.
    const script = `const limit = Error.stackTraceLimit; Object.seal(Error);
      const { captureCallSite } = await import(process.argv[1]);
      captureCallSite(() => undefined);
      process.stdout.write(String(Error.stackTraceLimit === limit));`;
    const module = new URL('./source.ts', import.meta.url).href;
    const result = execFileSync(process.execPath, ['--input-type=module', '--eval', script, module], {
      encoding: 'utf8',
    });
    expect(result).toBe('true');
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
