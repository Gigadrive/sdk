// @vitest-environment jsdom
import { PassThrough } from 'node:stream';
import { text } from 'node:stream/consumers';
import { act, createElement, Suspense, type ReactNode } from 'react';
import { createRoot, hydrateRoot, type Root } from 'react-dom/client';
import { renderToPipeableStream, renderToString } from 'react-dom/server.node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ReactEntry from './react';
import type { ClientFlagValues, FlagsProviderProps } from './react';

const ANN = { 'new-checkout': true, theme: 'dark' };
const BEN = { 'new-checkout': false, theme: 'light' };
const NEITHER = 'false plain';

let entry: typeof ReactEntry;
let root: Root | undefined;
let container: HTMLElement;
let warn: ReturnType<typeof vi.spyOn>;
let error: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  // What was reported is remembered, so each test loads the page anew.
  vi.resetModules();
  Reflect.deleteProperty(globalThis, Symbol.for('@gigadrive/sdk/flags/react/3'));
  entry = await import('./react');
  container = document.createElement('div');
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  expect(error.mock.calls).toEqual([]);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Shows both flags, and what it showed before. */
const seen: string[] = [];
const Page = ({ from = entry }: { from?: typeof ReactEntry }) => {
  const shown = `${String(from.useFlag('new-checkout', false))} ${from.useFlag('theme', 'plain')}`;
  seen.push(shown);
  return createElement('p', null, shown);
};
const page = (values: FlagsProviderProps['values'], children: ReactNode = createElement(Page)) =>
  createElement(entry.FlagsProvider, { values }, children);
const show = async (element: ReactNode) => {
  root ??= createRoot(container);
  const { render } = root;
  await act(async () => render.call(root, element));
  return container.textContent;
};
/** Values that a browser loads itself, and that arrive when a test says so. */
const loading = () => {
  let arrive: (values: ClientFlagValues) => void = () => undefined;
  let fail: (error: Error) => void = () => undefined;
  const values = new Promise<ClientFlagValues>((resolve, reject) => {
    arrive = resolve;
    fail = reject;
  });
  return {
    values,
    arrive: (next: ClientFlagValues) => act(async () => arrive(next)),
    fail: () => act(async () => fail(new Error('offline'))),
  };
};

describe('values from the server', () => {
  it('are the same on the server, during hydration and after it', async () => {
    container.innerHTML = renderToString(page(ANN));
    expect(container.textContent).toBe('true dark');
    seen.length = 0;
    await act(async () => {
      root = hydrateRoot(container, page(ANN), {
        onRecoverableError: (problem) => {
          throw problem;
        },
      });
    });
    expect(new Set(seen)).toEqual(new Set(['true dark']));
    expect(warn).not.toHaveBeenCalled();
  });

  it('never reach another request that renders at the same time', async () => {
    /** Suspends in the middle of the page, so that all requests are open at once. */
    const request = async (values: ClientFlagValues, ms: number) => {
      let ready = false;
      const wait = new Promise<void>((resolve) => setTimeout(resolve, ms)).then(() => void (ready = true));
      const Late = () => {
        if (!ready) throw wait;
        return createElement(Page);
      };
      const body = page(values, [
        createElement(Page, { key: 1 }),
        createElement(Suspense, { key: 2 }, createElement(Late)),
      ]);
      const output = new PassThrough();
      const stream = renderToPipeableStream(body, { onAllReady: () => stream.pipe(output) });
      return (await text(output)).match(/<p>[^<]*/g);
    };
    const requests = Array.from({ length: 40 }, (_, index) => request(index % 2 ? ANN : BEN, (index * 7) % 20));
    for (const [index, paragraphs] of (await Promise.all(requests)).entries()) {
      const mine = index % 2 ? '<p>true dark' : '<p>false light';
      expect(paragraphs).toEqual([mine, mine]);
    }
  });

  it('change at once for somebody else, and end after signing out', async () => {
    expect(await show(page(ANN))).toBe('true dark');
    seen.length = 0;
    expect(await show(page(BEN))).toBe('false light');
    expect(await show(page(null))).toBe(NEITHER);
    expect(new Set(seen)).toEqual(new Set(['false light', NEITHER]));
    expect(warn).not.toHaveBeenCalled();
  });

  it('are text, whatever a string flag contains', () => {
    const script = '</script><script>alert(1)</script>';
    const html = renderToString(page({ ...ANN, theme: script }));
    expect(html).not.toContain('<script');
    expect(html).toContain('&lt;script&gt;');
  });
});

describe('values that a browser loads', () => {
  it('replace the fallbacks when they arrive', async () => {
    const mine = loading();
    expect(renderToString(page(mine.values))).toContain(NEITHER);
    expect(await show(page(mine.values))).toBe(NEITHER);
    await mine.arrive(ANN);
    expect(container.textContent).toBe('true dark');
    expect(warn).not.toHaveBeenCalled();
  });

  it('are gone at once for somebody else, and those of before cannot come back', async () => {
    const [ann, late, ben] = [loading(), loading(), loading()];
    await show(page(ann.values));
    await ann.arrive(ANN);
    expect(container.textContent).toBe('true dark');
    seen.length = 0;
    expect(await show(page(late.values))).toBe(NEITHER);
    await show(page(ben.values));
    await ben.arrive(BEN);
    await late.arrive(ANN);
    expect(container.textContent).toBe('false light');
    expect(seen).not.toContain('true dark');
    // The same promise again starts with the fallbacks too.
    expect(await show(page(null))).toBe(NEITHER);
  });

  it('are the fallbacks when loading fails', async () => {
    const mine = loading();
    await show(page(mine.values));
    await mine.fail();
    expect(container.textContent).toBe(NEITHER);
  });

  it('are the fallbacks when whoever loads them caught the failure and has nothing', async () => {
    // SAFETY: `fetch(...).then((r) => r.json()).catch(console.error)` has this type and brings `undefined`.
    const values = Promise.resolve(undefined) as Promise<unknown> as Promise<ClientFlagValues>;
    await show(page(values));
    expect(container.textContent).toBe(NEITHER);
  });
});

describe('a flag without a value', () => {
  it.each([
    ['the server did not pass this flag', { theme: 'dark' }, 'false dark'],
    ['the flag has another type', { ...ANN, 'new-checkout': 'yes' }, 'false dark'],
  ])('has its fallback and says once that %s', async (problem, values, expected) => {
    expect(await show(page(values))).toBe(expected);
    await show(page({ ...values }));
    expect(warn.mock.calls).toEqual([
      [expect.stringContaining(`useFlag('new-checkout') returns its fallback, because ${problem}`)],
    ]);
  });

  it('has its fallback without a provider', async () => {
    expect(await show(createElement(Page))).toBe(NEITHER);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('there is no FlagsProvider above it'));
  });

  it('is not found on the prototype', async () => {
    const Odd = () => createElement('p', null, entry.useFlag('constructor', 'none'));
    expect(await show(page(ANN, createElement(Odd)))).toBe('none');
  });
});

it('works across two copies of this file with one React', async () => {
  vi.resetModules();
  const other = await import('./react');
  expect(other.FlagsProvider).not.toBe(entry.FlagsProvider);
  expect(await show(page(ANN, createElement(Page, { from: other })))).toBe('true dark');
});
